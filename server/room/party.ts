import { randomUUID } from 'node:crypto'
import { accepts, defaults, type Catalog, type Game, type MapDefinition } from '../../sdk/catalog'
import {
  advancesLoading, inputLimit, launchBlocker, loadingIdleMs, loadingLimitMs, loadingReport, matchHeader, packet,
  readPacket, reconnectWindow, scoreRoster, validName, validResult, validRoundInfo, validScores, type Control,
  type ErrorEvent, type LiveNotice, type LoadingNotice, type LoadingReport, type Notice, type Room, type Scores, type Settings
} from '../../shared/protocol'
import { stateEncoder } from './state'
import { resultDetail } from './diagnostic'
import type { Dispatch, Host } from './host'
import type { Report } from './simulation'

export interface Peer {
  write(message: Notice | LiveNotice | LoadingNotice | Uint8Array, serializedState?: string): void
  close(code: number): void
  rtt: number | null
}

export interface Member {
  id: string
  peer?: Peer
  expiry?: NodeJS.Timeout
  beforeLeave?(): void
  forget(): void
}

type Action = Exclude<Control, { type: 'create' | 'join' | 'resume' | 'session-ack' | 'leave' }>
type Choice = { game: Game; map: MapDefinition }

export function choice(catalog: Catalog, gameId?: string, mapId?: string): Choice | undefined {
  const game = gameId === undefined ? catalog.games[0] : catalog.games.find(g => g.id === gameId)
  const map = mapId === undefined ? game?.maps[0] : game?.maps.find(m => m.id === mapId)
  if (game && map) return { game, map }
}

export function error(message: string, code: ErrorEvent['code'] = 'other'): ErrorEvent {
  return { type: 'error', code, message }
}

export const badName = error('Choose a name with 1 to 24 visible characters.', 'bad-name')

function sameScores(before: Scores, after: Scores): boolean {
  const keys = Object.keys(after)
  return keys.length === Object.keys(before).length && keys.every(id => before[id] === after[id])
}

export class Party {
  readonly room: Room
  private readonly members = new Map<string, Member>()
  private loadingTimer?: NodeJS.Timeout
  private loadingDeadline?: NodeJS.Timeout
  private loadingNotice?: NodeJS.Timeout
  private dispatch?: Dispatch
  private header?: Uint8Array
  private base?: string
  private pending?: NodeJS.Timeout
  private nextUpdate = 0

  constructor(code: string, hostId: string, private readonly catalog: Catalog,
              private selected: Choice, private readonly host: Host) {
    const { game, map } = selected
    this.room = {
      code, hostId, players: [], disconnected: [], ping: {}, phase: 'lobby',
      gameId: game.id, mapId: map.id, gameSettings: defaults(game.settings), mapSettings: defaults(map.settings),
      match: null, ready: [], scores: {}, teamScores: {}, startedAt: null, result: null, note: ''
    }
  }

  // A party can restore thousands of settings or reconnect as a group.
  // Change the room immediately. Combine large displays for existing players,
  // but give a joining or returning player a complete state on this turn.
  private publishChanges(arriving?: Member) {
    const delay = this.nextUpdate - performance.now()
    if (delay <= 0) return this.broadcast()
    this.pending ??= setTimeout(() => this.broadcast(), Math.ceil(delay))
    if (arriving?.peer) {
      const selfId = arriving.id
      const state = stateEncoder(this.catalog, this.room)
      arriving.peer.write({ type: 'state', selfId, room: this.room }, state.message(selfId))
    }
  }

  private broadcast() {
    clearTimeout(this.pending)
    this.pending = undefined
    // This state already carries any queued loading updates.
    this.cancelLoadingNotice()
    // A reconnect, departure or any other structural change gets a new reference.
    this.base = this.room.match ? randomUUID() : undefined
    const encode = stateEncoder(this.catalog, this.room, this.base)
    this.nextUpdate = performance.now() + encode.interval
    for (const [selfId, { peer }] of this.members) {
      peer?.write({ type: 'state', selfId, room: this.room, base: this.base }, encode.message(selfId))
    }
  }

  private broadcastLoading() {
    if (!this.base || this.room.phase !== 'loading') return this.broadcast()
    // A queued roster change makes the old indices unsafe. Its full state
    // will include the latest progress and readiness.
    if (this.pending) return
    this.cancelLoadingNotice()
    const { players, ready, loading, ping } = this.room
    const message: LoadingNotice = {
      type: 'loading', base: this.base,
      ready: ready.map(id => players.findIndex(p => p.id === id)),
      loading: players.map(p => loading?.[p.id] ?? null),
      ping: players.map(p => ping[p.id])
    }
    for (const { peer } of this.members.values()) peer?.write(message)
  }

  private broadcastLive() {
    if (this.room.phase === 'loading') return this.broadcastLoading()
    const { match, players, ping, scores, teamScores } = this.room
    if (!this.base || !match || this.room.phase !== 'playing') return this.broadcast()
    if (this.pending) return // Wait for the new player order before using indices.
    // A player can leave a running match and still have a score. A computer
    // has a place on the scoreboard but never a connection.
    const column = (values: Scores, keys: { id: string }[]) =>
      keys.map(({ id }) => Object.hasOwn(values, id) ? values[id] : null)
    const message: LiveNotice = {
      type: 'live', base: this.base,
      ping: players.map(p => ping[p.id]),
      scores: column(scores, scoreRoster(match, this.room)),
      teamScores: column(teamScores, this.selected.map.teams)
    }
    for (const { peer } of this.members.values()) peer?.write(message)
  }

  refreshPing() {
    let changed = false
    for (const [id, { peer }] of this.members) {
      const current = peer?.rtt === null || !peer ? null : Math.round(peer.rtt)
      const before = this.room.ping[id]
      if (before === current || before !== null && current !== null && Math.abs(before - current) < 2) continue
      this.room.ping[id] = current
      changed = true
    }
    if (changed) {
      if (this.room.phase === 'lobby') this.publishChanges()
      else this.broadcastLive()
    }
  }

  add(member: Member, name: string, saved?: Settings) {
    const { game, map } = this.selected
    const { players } = this.room
    const settings = defaults(game.playerSettings)
    for (const field of game.playerSettings) {
      if (saved && Object.hasOwn(saved, field.id) && accepts(field, saved[field.id])) settings[field.id] = saved[field.id]
    }
    const size = (id: string) => players.filter(p => p.team === id).length
    let team: string | null = null
    for (const side of map.teams) if (team === null || size(side.id) < size(team)) team = side.id
    players.push({ id: member.id, name, team, settings })
    this.room.ping[member.id] = null
    this.members.set(member.id, member)
    this.publishChanges(member)
  }

  lost(member: Member) {
    const { id } = member
    member.peer = undefined
    this.room.ping[id] = null
    this.room.disconnected.push(id)
    this.dispatch?.({ type: 'disconnect', id })
    member.expiry = setTimeout(() => this.remove(member), reconnectWindow)
    this.publishChanges()
  }

  resume(member: Member, peer: Peer) {
    const { id } = member
    clearTimeout(member.expiry)
    if (member.peer) {
      // The old socket can still look open after a route change.
      member.peer.close(4002)
      this.dispatch?.({ type: 'disconnect', id })
    }
    member.peer = peer
    this.room.ping[id] = null
    this.room.disconnected = this.room.disconnected.filter(p => p !== id)
    this.dispatch?.({ type: 'reconnect', id })
    if (this.room.phase === 'loading') {
      this.tryStart()
      if (!this.room.match) return this.broadcast()
    }
    this.publishChanges(member)
  }

  remove(member: Member) {
    const { id, peer } = member
    // Close dependent seats before choosing the next party host.
    member.beforeLeave?.()
    if (!this.members.delete(id)) return
    clearTimeout(member.expiry)
    member.peer = undefined
    const room = this.room
    const phase = room.phase
    room.players = room.players.filter(p => p.id !== id)
    room.disconnected = room.disconnected.filter(p => p !== id)
    room.ready = room.ready.filter(p => p !== id)
    delete room.ping[id]
    member.forget()
    if (!room.players.length) return this.dispose()
    if (room.hostId === id) {
      room.hostId = room.players.find(p => this.members.get(p.id)?.peer)?.id ?? room.players[0].id
      if (room.phase === 'playing') this.dispatch?.({ type: 'handoff' })
    }
    if (room.phase === 'loading') {
      this.reset('A player left during loading. Start again when everyone is here.')
    } else if (room.phase === 'playing') {
      if (room.players.length < this.selected.map.minPlayers) this.reset('Too few players remain to continue.')
      else if (peer) this.dispatch?.({ type: 'disconnect', id })
    }
    if (phase !== room.phase) return this.broadcast()
    this.publishChanges()
  }

  dispose() {
    clearTimeout(this.pending)
    this.stopMatch()
    for (const member of this.members.values()) clearTimeout(member.expiry)
  }

  private stopMatch() {
    this.stopLoading()
    this.dispatch?.({ type: 'stop' })
    this.dispatch = undefined
    this.header = undefined
  }

  private reset(note: string) {
    this.stopMatch()
    const room = this.room
    room.phase = 'lobby'
    room.match = null
    delete room.computerPlayers
    delete room.practice
    room.ready = []
    room.scores = {}
    room.teamScores = {}
    room.startedAt = null
    room.result = null
    room.note = note
  }

  private launch() {
    this.reset('')
    const { players, hostId, gameId, mapId, gameSettings, mapSettings } = this.room
    this.room.match = structuredClone({ id: randomUUID(), hostId, players, gameId, mapId, gameSettings, mapSettings })
    this.room.phase = 'loading'
    this.loadingTimer = setTimeout(this.timedOut, loadingIdleMs)
    this.loadingDeadline = setTimeout(this.timedOut, loadingLimitMs)
  }

  private readonly timedOut = () => {
    this.reset('The game took too long to load. Try starting again.')
    this.broadcast()
  }

  private stopLoading() {
    clearTimeout(this.loadingTimer)
    clearTimeout(this.loadingDeadline)
    this.cancelLoadingNotice()
    delete this.room.loading
  }

  private cancelLoadingNotice() {
    clearTimeout(this.loadingNotice)
    this.loadingNotice = undefined
  }

  private progress(id: string, report: LoadingReport) {
    const room = this.room
    if (room.ready.includes(id)) return
    const reports = room.loading ??= {}
    if (!advancesLoading(reports[id], report)) return
    reports[id] = report
    this.advanced()
    // Share one timer across both stages and all seats. A burst cannot postpone delivery.
    this.loadingNotice ??= setTimeout(() => this.broadcastLoading(), 1000)
  }

  private advanced() {
    clearTimeout(this.loadingTimer)
    this.loadingTimer = setTimeout(this.timedOut, loadingIdleMs)
  }

  private tryStart() {
    const { match, ready, players, disconnected } = this.room
    if (!match || ready.length !== players.length || disconnected.length || this.dispatch) return
    this.dispatch = this.host.open(match, report => {
      if (this.room.match?.id === match.id) this.report(report)
    })
    if (!this.dispatch) this.reset('The host is running too many games. Try again after a round ends.')
  }

  private report(event: Report) {
    const room = this.room
    const match = room.match!
    const { map, game } = this.selected
    switch (event.type) {
      case 'online':
        if (!validRoundInfo(event, match, map)) {
          this.host.warn(match, 'roster')
          this.reset('The game returned invalid round information.')
          break
        }
        room.computerPlayers = event.computerPlayers
        room.practice = event.practice
        this.stopLoading()
        room.phase = 'playing'
        room.startedAt = Date.now()
        this.header = matchHeader(match.id)
        this.dispatch!({ type: 'start' })
        for (const id of room.disconnected) this.dispatch!({ type: 'disconnect', id })
        break
      case 'data': {
        if (!this.header) return
        const bytes = packet(this.header, event.payload)
        if (event.playerId !== undefined) this.members.get(event.playerId)?.peer?.write(bytes)
        else for (const { peer } of this.members.values()) peer?.write(bytes)
        return
      }
      case 'update':
        if (!validScores(event.scores, scoreRoster(match, room)) || !validScores(event.teamScores, map.teams)) {
          this.host.warn(match, 'scores')
          return
        }
        // A periodic scoreboard sample can be unchanged for many seconds.
        // Avoid resending every player's full settings and roster in that case.
        if (sameScores(room.scores, event.scores) && sameScores(room.teamScores, event.teamScores)) return
        room.scores = event.scores
        room.teamScores = event.teamScores
        return this.broadcastLive()
      case 'finish': {
        const { scores, teamScores, winner, stats } = event
        const { computerPlayers, practice } = room
        const result = { match, scores, teamScores, winner, stats, computerPlayers, practice }
        if (validResult(result, game, map)) {
          this.reset('')
          room.result = result
        } else {
          this.host.warn(match, 'result', undefined, undefined, resultDetail(result, game, map))
          this.reset('The game returned an invalid result.')
        }
        break
      }
      case 'failed':
        this.host.warn(match, event.operation, event.tick, event.stall, event.detail)
        this.reset('The game stopped unexpectedly. The party is still here.')
        break
      case 'alive': return
    }
    this.broadcast()
  }

  input(id: string, bytes: Uint8Array, rttMs: number) {
    if (!this.header) return
    const payload = readPacket(this.header, bytes, inputLimit)
    if (payload) this.dispatch?.({ type: 'input', id, payload, rttMs })
  }

  act(id: string, command: Action): ErrorEvent | undefined {
    const room = this.room
    const { players, hostId, phase } = room
    const player = players.find(p => p.id === id)
    if (!player) return
    const { game, map } = this.selected
    if ('matchId' in command) {
      if (phase !== 'loading' || command.matchId !== room.match?.id) return
      if (command.type === 'progress' || command.type === 'preparing') {
        this.progress(id, loadingReport(command))
        return
      }
      if (command.type === 'failed') this.reset(`${player.name} could not load the game.`)
      else {
        if (room.ready.includes(id)) return
        if (room.loading) {
          delete room.loading[id]
          if (!Object.keys(room.loading).length) delete room.loading
        }
        this.advanced()
        room.ready.push(id)
        this.tryStart()
        this.broadcastLoading()
        return
      }
      this.broadcast()
      return
    }
    const personal = command.type === 'rename' || command.type === 'team' ||
      command.type === 'setting' && command.scope === 'player'
    if (!personal && id !== hostId) return error('Only the host can do that.')
    if (command.type !== 'return' && phase !== 'lobby') return error('Return to the lobby first.', 'in-progress')
    switch (command.type) {
      case 'select': {
        const next = choice(this.catalog, command.gameId, command.mapId)
        if (!next) return error('That game or map is unavailable.')
        if (next.map === map && next.game === game) return
        if (next.game !== game) {
          room.gameId = next.game.id
          room.gameSettings = defaults(next.game.settings)
          for (const p of players) p.settings = defaults(next.game.playerSettings)
        }
        room.mapId = next.map.id
        room.mapSettings = defaults(next.map.settings)
        const teams = next.map.teams
        players.forEach((p, index) => { p.team = teams.length ? teams[index % teams.length].id : null })
        this.selected = next
        break
      }
      case 'setting': {
        const [fields, settings] = command.scope === 'game' ? [game.settings, room.gameSettings] :
          command.scope === 'map' ? [map.settings, room.mapSettings] : [game.playerSettings, player.settings]
        const field = fields.find(f => f.id === command.id)
        if (!field || !accepts(field, command.value)) return error('Choose a valid setting.')
        if (settings[field.id] === command.value) return
        settings[field.id] = command.value
        this.publishChanges()
        return
      }
      case 'rename': {
        const name = command.name.trim()
        if (!validName(name)) return badName
        if (player.name === name) return
        player.name = name
        this.publishChanges()
        return
      }
      case 'team':
        if (!map.teams.some(t => t.id === command.team)) return error('Choose a team on this map.')
        if (player.team === command.team) return
        player.team = command.team
        this.publishChanges()
        return
      case 'remove': {
        const member = this.members.get(command.playerId)
        if (!member || member.id === id) return error('Choose another player in this room.')
        member.peer?.write(error('The host removed you from the room.', 'removed'))
        member.peer?.close(4002)
        this.remove(member)
        return
      }
      case 'launch': {
        const reason = launchBlocker(room, map)
        if (reason) return error(reason)
        this.launch()
        break
      }
      case 'return':
        // The game can finish while the host's End match command is in flight.
        if (phase === 'lobby') return
        this.reset('')
        break
    }
    this.broadcast()
  }
}
