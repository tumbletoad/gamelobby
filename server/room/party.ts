import { randomUUID } from 'node:crypto'
import {
  accepts, defaults, hasMode, type Catalog, type Game, type MapDefinition
} from '../../sdk/catalog'
import {
  advanceDelay, inputLimit, launchBlocker, loadingIdleMs, matchHeader, needsTeams, packet,
  readPacket, reconnectWindow, scoreRoster, seatedPlayers, selectionKey, selectionRules, validName, validResult, validRoundInfo, validScores, type Control,
  type ErrorEvent, type LiveNotice, type LoadingCommand, type LoadingNotice, type Notice, type QueueEntry, type Room, type Scores, type Settings
} from '../../shared/protocol'
import { LoadingSeat } from './loading'
import { stateEncoder } from './state'
import { editQueue, entry, setMode } from './queue'
import { drawTeams, smallestSide } from './teams'
import { resultDetail } from './diagnostic'
import { isVisitCommand } from '../../shared/proposal'
import { partyVisits, type StartGroup } from './visits'
import type { Dispatch, Host } from './host'
import type { Report } from './simulation'

export interface Peer {
  /** Existing sockets can outlive the listener serving the game files. */
  canLoad?(): boolean
  write(message: Notice | LiveNotice | LoadingNotice | Uint8Array, serializedState?: string): void
  close(code: number): void
  rtt: number | null
}

export interface Member {
  id: string
  /** Position in the map's team list. Survives individual rounds and transport changes. */
  side?: number
  /** Validated player choices for games the party has set aside. */
  preferences?: Map<Game, Settings>
  peer?: Peer
  expiry?: NodeJS.Timeout
  beforeLeave?(): void
  /** Only a public server's own operator can block a further visit. */
  ban?(): boolean
  forget(): void
}

type Action = Exclude<Control, { type: 'create' | 'join' | 'resume' | 'session-ack' | 'leave' }>
type Choice = { game: Game; map: Game['maps'][number] }

export function choice(catalog: Catalog, gameId?: string, mapId?: string): Choice | undefined {
  const game = gameId === undefined ? catalog.games[0] : catalog.games.find(g => g.id === gameId)
  const map = mapId === undefined ? game?.maps[0] : game?.maps.find(m => m.id === mapId)
  if (game && map) return { game, map }
}

export function error(message: string, code: ErrorEvent['code'] = 'other'): ErrorEvent {
  return { type: 'error', code, message }
}

const playersChanged = 'The countdown stopped because the party changed. The host can start when everyone is ready.'
const networkOff = 'The round didn’t start automatically because “Open to your network” was off.'
const friendJoined = 'A friend joined the round. The host can start when everyone is ready.'
/** What only the round they were about can use. */
const roundNotes = [playersChanged, friendJoined, networkOff]
export const badName = error('Choose a name with 1 to 24 visible characters.', 'bad-name')

function sameScores(before: Scores, after: Scores): boolean {
  const keys = Object.keys(after)
  return keys.length === Object.keys(before).length && keys.every(id => before[id] === after[id])
}

// Catalog IDs cannot contain a slash. Two modes can share a field name and still need different values.
function rulesKey({ gameId, mapId, modeId }: Pick<QueueEntry, 'gameId' | 'mapId' | 'modeId'>) {
  return [gameId, mapId, modeId].join('/')
}

export class Party {
  readonly room: Room
  private readonly visits?: ReturnType<typeof partyVisits>
  private readonly members = new Map<string, Member>()
  // Only viewers whose frame has started need snapshots. Unlike a seat, a
  // subscription belongs to a connection and lasts for at most one round.
  private readonly viewers = new Set<string>()
  private mergedSides?: { count: number; assignments: Map<number, number> }
  private readonly loadingSeats = new Map<string, LoadingSeat>()
  private starting?: NodeJS.Timeout
  private loadingNotice?: NodeJS.Timeout
  private downloadNotice?: NodeJS.Timeout
  private advanceTimer?: NodeJS.Timeout
  private rotated?: () => void
  private readonly deferred = new WeakMap<QueueEntry, { game: Settings; map: Settings; modeId?: string }>()
  private readonly playedGames = new Map<Game, Settings>()
  private readonly playedMaps = new Map<string, Settings>()
  private dispatch?: Dispatch
  private header?: Uint8Array
  private base?: string
  private pending?: NodeJS.Timeout
  private nextUpdate = 0
  /** Everyone without a place who did not say they sit out, in the order in which they began to wait. */
  private line: string[] = []

  constructor(code: string, hostId: string, private readonly catalog: Catalog,
              private selected: Choice | undefined, private readonly host: Host, startGroup?: StartGroup) {
    this.room = {
      code, hostId, players: [], seats: [], queue: [], autoNext: false, disconnected: [], ping: {}, phase: 'lobby',
      spectators: [], sittingOut: [], readyUp: [], downloads: {},
      ...(selected && { gameId: selected.game.id, mapId: selected.map.id }),
      gameSettings: defaults(selected?.game.settings ?? []), mapSettings: defaults(selected?.map.settings ?? []),
      match: null, ready: [], scores: {}, teamScores: {}, startedAt: null, result: null, note: ''
    }
    if (startGroup) this.visits = partyVisits(this.room, startGroup, () => {
      this.cancelAdvance()
      this.publishChanges()
    }, (playerId, id, request, ticket) => this.members.get(playerId)?.peer?.write({ type: 'visit', id, request, ticket }))
  }

  // A party can restore thousands of settings or reconnect as a group.
  // Change the room immediately. Combine large displays for existing players,
  // but give a joining or returning player a complete state on this turn.
  private publishChanges(arriving?: Member) {
    this.checkRotation()
    this.waiting()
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
    this.checkRotation()
    this.waiting()
    clearTimeout(this.pending)
    this.pending = undefined
    clearTimeout(this.downloadNotice)
    this.downloadNotice = undefined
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
      teamScores: column(teamScores, this.selected!.map.teams)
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

  canSpectate() {
    return this.selected?.game.spectators === true
  }

  startServer(id: string, places: number, rotated?: () => void) {
    this.rotated = rotated
    // The owner may have changed their private nickname before publishing.
    for (const item of this.room.queue) item.addedBy = this.room.players[0].name
    this.room.publicServer = { id, places, waiting: [], watchOnly: [], rotating: false }
    this.room.autoNext = true
    // Nobody waits for a place on a server. The owner is alone here and gets theirs now.
    const [owner] = this.room.players
    if (!this.room.seats.includes(owner.id) && !this.room.sittingOut.includes(owner.id)) {
      this.join(owner)
      this.room.seats.push(owner.id)
    }
    this.broadcast()
  }

  closeServer() {
    // Drop the entire dedicated room without promoting a visitor or advertising a private invitation.
    this.rotated = undefined
    this.dispose()
    const members = [...this.members.values()]
    this.members.clear()
    this.room.players = []
    for (const member of members) {
      if (member.id !== this.room.hostId) member.peer?.write(error('The host closed this server.', 'removed'))
      member.peer?.close(4002)
      member.peer = undefined
      member.forget()
    }
  }

  admit(group: { member: Member; name: string; spectator: boolean }[]) {
    // Everyone sees the complete batch in their first update.
    for (const { member, name, spectator } of group) {
      if (spectator) this.room.publicServer!.watchOnly.push(member.id)
      this.insert(member, name, undefined, spectator)
    }
    this.broadcast()
  }

  add(member: Member, name: string, saved?: Settings, spectator = false) {
    this.visits?.cancelProposal()
    this.insert(member, name, saved, spectator)
    this.publishChanges(member)
  }

  private insert(member: Member, name: string, saved: Settings | undefined, spectator: boolean) {
    const fields = this.selected?.game.playerSettings ?? []
    const { players, seats } = this.room
    const settings = defaults(fields)
    for (const field of fields) {
      if (saved && Object.hasOwn(saved, field.id) && accepts(field, saved[field.id])) settings[field.id] = saved[field.id]
    }
    let team = null
    if (spectator) {
      this.room.sittingOut.push(member.id)
      this.room.spectators.push(member.id)
    } else if (this.room.publicServer && this.room.phase !== 'lobby') {
      this.room.publicServer.waiting.push(member.id)
    } else if (this.selected && seats.length < this.selected.map.maxPlayers) {
      if (!this.room.publicServer) this.cancelAdvance(friendJoined)
      const { teams } = this.selected.map
      member.side = teams.length > 1 ? smallestSide(teams, players) : undefined
      team = teams[member.side ?? 0]?.id ?? null
      seats.push(member.id)
    }
    const player = { id: member.id, name, team, settings }
    if (!players.length && this.selected) this.room.queue.push(entry(player, this.selected.game.id, this.selected.map.id))
    players.push(player)
    this.room.ping[member.id] = null
    this.members.set(member.id, member)
  }

  private applyHead() {
    const room = this.room
    const head = room.queue[0]
    this.cancelAdvance()
    // That was about the round before this one.
    if (roundNotes.includes(room.note)) room.note = ''
    room.readyUp = []
    // Choosing to watch one game does not opt a friend into a different
    // game. Stay out of the roster until they take a place again.
    if (room.gameId !== head?.gameId) room.spectators = []
    if (room.gameId !== head?.gameId || room.mapId !== head?.mapId) room.downloads = {}
    // Two changes can arrive before the next broadcast. A client that
    // never saw the intervening game won't know to resend its preferences.
    const previous = this.selected?.game
    if (previous?.playerSettings.length && previous.id !== head?.gameId) {
      for (const player of room.players) {
        const member = this.members.get(player.id)!
        member.preferences ??= new Map()
        member.preferences.set(previous, player.settings)
      }
    }
    if (!head) {
      this.selected = undefined
      delete room.gameId
      delete room.mapId
      delete room.modeId
      room.gameSettings = {}
      room.mapSettings = {}
      room.seats = []
      for (const player of room.players) {
        player.team = null
        player.settings = {}
      }
      return
    }

    // A friend can push the host's configured choice back in the queue.
    // Restore only the settings for those rules when it gets another turn.
    const saved = this.deferred.get(head)
    this.deferred.delete(head)
    const same = room.gameId === head.gameId && room.mapId === head.mapId && room.modeId === head.modeId
    const { game, map } = selectionRules(this.catalog, head)!
    if (game !== this.selected?.game) {
      room.gameId = game.id
      const last = this.playedGames.get(game)
      room.gameSettings = last ? { ...last } : defaults(game.settings)
      for (const player of room.players) {
        player.settings = this.members.get(player.id)!.preferences?.get(game) ?? defaults(game.playerSettings)
      }
    }
    if (saved) room.gameSettings = saved.game
    if (saved && saved.modeId === head.modeId) room.mapSettings = saved.map
    else if (!same) {
      const last = this.playedMaps.get(rulesKey(head))
      room.mapSettings = last ? { ...last } : defaults(map.settings)
    }
    if (same) return
    room.mapId = map.id
    if (head.modeId === undefined) delete room.modeId
    else room.modeId = head.modeId
    this.arrange(map)
    this.selected = { game, map }
  }

  private arrange(map: MapDefinition) {
    const { teamPolicy, seats, publicServer } = this.room
    const { teams } = map
    // A server gives its places by reservation, whatever a larger map still holds.
    this.room.seats = seats.concat(publicServer ? [] : this.waiting()).slice(0, map.maxPlayers)
    for (const p of this.room.players) p.team = null
    const players = seatedPlayers(this.room)
    // Neither individual play nor a single co-op side gives anyone a choice of teammates.
    if (teams.length < 2) {
      for (const p of players) p.team = teams[0]?.id ?? null
      return
    }
    const retain = teamPolicy === 'keep' || teamPolicy === 'shuffle'
    const displaced = new Map<number, typeof players>()
    players.forEach((p, index) => {
      const seat = this.members.get(p.id)!
      if (!retain) seat.side = index % teams.length
      p.team = seat.side === undefined ? null : teams[seat.side]?.id ?? null
      if (seat.side !== undefined && p.team === null) {
        const group = displaced.get(seat.side) ?? []
        group.push(p)
        displaced.set(seat.side, group)
      }
    })
    // Keep temporary groups through maps with the same number of sides, even if a player switched teams.
    // The original side stays on each seat so it can return when more teams are available.
    const previous = this.mergedSides?.count === teams.length ? this.mergedSides.assignments : undefined
    const assignments = new Map<number, number>()
    for (const [from, group] of [...displaced].sort(([a], [b]) => a - b)) {
      const side = previous?.get(from) ?? smallestSide(teams, players)
      assignments.set(from, side)
      for (const p of group) p.team = teams[side].id
    }
    this.mergedSides = assignments.size ? { count: teams.length, assignments } : undefined
    // Newcomers pick from the sides left after all saved groups are seated.
    for (const p of players) if (p.team === null) {
      const side = smallestSide(teams, players)
      this.members.get(p.id)!.side = side
      p.team = teams[side].id
    }
  }

  private watch(id: string, active: boolean) {
    const before = this.viewers.size > 0
    if (active) this.viewers.add(id)
    else this.viewers.delete(id)
    if (before !== (this.viewers.size > 0)) this.dispatch?.({ type: 'spectators', active })
  }

  private clearReady(id: string) {
    this.room.readyUp = this.room.readyUp.filter(p => p !== id)
  }

  private clearStatus(id: string) {
    this.watch(id, false)
    this.clearReady(id)
    delete this.room.downloads[id]
  }

  lost(member: Member) {
    const { id } = member
    this.visits?.cancelProposal()
    this.clearStatus(id)
    member.peer = undefined
    this.room.ping[id] = null
    this.room.disconnected.push(id)
    if (this.room.seats.includes(id) || this.room.hostId === id) this.cancelAdvance(playersChanged)
    if (this.room.seats.includes(id)) this.dispatch?.({ type: 'disconnect', id })
    member.expiry = setTimeout(() => this.remove(member), reconnectWindow)
    this.publishChanges()
  }

  resume(member: Member, peer: Peer) {
    const { id } = member
    this.visits?.cancelProposal()
    clearTimeout(member.expiry)
    if (member.peer) {
      // The old socket can still look open after a route change.
      this.clearStatus(id)
      if (this.room.seats.includes(id) || this.room.hostId === id) this.cancelAdvance(playersChanged)
      member.peer.close(4002)
      if (this.room.seats.includes(id)) this.dispatch?.({ type: 'disconnect', id })
    }
    member.peer = peer
    this.room.ping[id] = null
    this.room.disconnected = this.room.disconnected.filter(p => p !== id)
    // A place can have opened while they were away.
    if (this.fill()) this.cancelAdvance(friendJoined)
    if (this.room.seats.includes(id)) this.dispatch?.({ type: 'reconnect', id })
    if (this.room.phase === 'loading') {
      this.tryStart()
      if (!this.room.match) return this.broadcast()
    }
    this.publishChanges(member)
  }

  remove(member: Member) {
    // Close dependent seats before choosing the next party host.
    member.beforeLeave?.()
    if (!this.members.delete(member.id)) return
    this.depart(member)
    // An operator can admit or close somebody else from here, so the room has to be whole again.
    member.forget()
  }

  private depart(member: Member) {
    const { id, peer } = member
    clearTimeout(member.expiry)
    member.peer = undefined
    const room = this.room
    const phase = room.phase
    const seated = room.seats.includes(id)
    if (seated || room.hostId === id) this.cancelAdvance(playersChanged)
    room.seats = room.seats.filter(p => p !== id)
    room.spectators = room.spectators.filter(p => p !== id)
    room.sittingOut = room.sittingOut.filter(p => p !== id)
    if (room.publicServer) {
      room.publicServer.waiting = room.publicServer.waiting.filter(p => p !== id)
      room.publicServer.watchOnly = room.publicServer.watchOnly.filter(p => p !== id)
    }
    room.players = room.players.filter(p => p.id !== id)
    room.disconnected = room.disconnected.filter(p => p !== id)
    room.ready = room.ready.filter(p => p !== id)
    this.clearStatus(id)
    delete room.ping[id]
    if (!room.players.length) return this.dispose()
    if (room.hostId === id) {
      room.autoNext = false
      if (phase === 'loading' && !seated) {
        // Keep the captain everyone is already loading.
        room.hostId = room.match!.hostId
      } else if (phase === 'playing' && room.seats.length) {
        // A viewer must not gain the power to end a round, even while the players reconnect.
        room.hostId = room.players.find(p => this.members.get(p.id)?.peer && room.seats.includes(p.id))?.id ?? room.seats[0]
      } else {
        const online = room.players.filter(p => this.members.get(p.id)?.peer)
        room.hostId = online.find(p => !room.spectators.includes(p.id))?.id ?? online[0]?.id ?? room.players[0].id
      }
      this.clearReady(room.hostId)
      // The worker can already have the organizer's timer while it starts.
      this.dispatch?.({ type: 'handoff' })
    }
    this.visits?.departed(id)
    if (seated && room.phase === 'loading') {
      this.interrupted('A player left during loading.')
    } else if (seated && room.phase === 'playing') {
      if (room.seats.length < this.selected!.map.minPlayers) this.interrupted('Too few players remain to continue.')
      else if (peer) this.dispatch?.({ type: 'disconnect', id })
    }
    if (phase !== room.phase) return this.broadcast()
    this.fill()
    this.publishChanges()
  }

  dispose() {
    this.visits?.end()
    clearTimeout(this.pending)
    clearTimeout(this.downloadNotice)
    this.stopAdvance()
    this.stopMatch()
    for (const member of this.members.values()) clearTimeout(member.expiry)
  }

  private stopMatch() {
    this.stopLoading()
    this.viewers.clear()
    this.dispatch?.({ type: 'stop' })
    this.dispatch = undefined
    this.header = undefined
  }

  /** `note` says why, to those who watched the seconds. It also makes an earlier Launch stale, so only the host's own edits go without. */
  private cancelAdvance(note?: string) {
    // A public roster change only pauses the timer if it breaks quorum.
    if (this.room.publicServer?.rotating) return
    if (note && this.room.advanceAt !== undefined) this.room.note = note
    this.stopAdvance()
  }

  private stopAdvance() {
    clearTimeout(this.advanceTimer)
    this.advanceTimer = undefined
    delete this.room.advanceAt
  }

  private seatsCanLoad() {
    return this.room.seats.every(id => this.members.get(id)?.peer?.canLoad?.() !== false)
  }

  private nextRound() {
    const room = this.room
    if (room.publicServer) {
      // The completed entry may already be on its way back as a stale edit.
      const again = { ...room.queue.shift()!, id: randomUUID() }
      this.deferred.set(again, { game: { ...room.gameSettings }, map: { ...room.mapSettings }, modeId: room.modeId })
      room.queue.push(again)
      room.publicServer.rotating = true
      this.applyHead()
      // Checking the directory lease can close this room. Finish resetting it first.
      if (this.rotated) queueMicrotask(this.rotated)
    } else {
      // Keep a final choice available for a rematch. Never silently loop.
      const advance = room.queue.length > 1
      if (advance) {
        room.queue.shift()
        this.applyHead()
      }
      // Offering places on the previous map first would put those friends at the back
      // of the line if the new map had no room for them.
      this.fill()
      if (!advance) return
    }
    this.scheduleAdvance()
  }

  private checkRotation() {
    const room = this.room
    if (!room.publicServer?.rotating) return
    const { map } = this.selected!
    if (map.teams.length > 1 && room.seats.length >= map.minPlayers && needsTeams(room, map)) {
      // Fill only empty sides. A one-map rotation need never call arrange again.
      const players = seatedPlayers(room)
      const sides = map.teams.map(team => players.filter(p => p.team === team.id))
      sides.forEach((side, index) => {
        if (side.length) return
        const largest = sides.reduce((a, b) => a.length >= b.length ? a : b)
        const moved = largest.pop()!
        moved.team = map.teams[index].id
        this.members.get(moved.id)!.side = index
        side.push(moved)
      })
    }
    // A public server can regain quorum when someone joins or reconnects.
    if (this.advanceTimer && !this.canAdvance()) this.stopAdvance()
    if (!this.advanceTimer) this.scheduleAdvance()
  }

  private canAdvance() {
    const room = this.room
    if (!room.autoNext || room.phase !== 'lobby' || !this.members.get(room.hostId)?.peer ||
      !this.selected || launchBlocker(room, this.selected.map)) return false
    if (this.seatsCanLoad()) return true
    room.note = networkOff
    return false
  }

  private scheduleAdvance() {
    const room = this.room
    const { hostId, queue: [head] } = room
    if (!this.canAdvance()) return
    // A server can count down to the same round again.
    if (roundNotes.includes(room.note)) room.note = ''
    room.advanceAt = Date.now() + advanceDelay
    this.advanceTimer = setTimeout(() => {
      this.stopAdvance()
      if (room.queue[0] === head && room.hostId === hostId && this.canAdvance()) this.launch()
      this.broadcast()
    }, advanceDelay)
  }

  private interrupted(note: string) {
    const { publicServer, match, phase } = this.room
    this.reset(!publicServer && phase === 'loading' ? note + ' Start again when everyone is here.' : note)
    if (publicServer) {
      // Unlike a loader failure, losing a seat can resolve without the host changing anything.
      publicServer.interrupted = match!.id
      publicServer.rotating = true
    }
  }

  /** Puts somebody who takes a place on a side. */
  private join(player: Room['players'][number]) {
    const { teams } = this.selected!.map, { players, teamPolicy } = this.room, member = this.members.get(player.id)!
    const prior = teamPolicy === 'keep' ? member.side : undefined
    const count = teams.length
    let side = prior ?? smallestSide(teams, players)
    if (count > 1 && prior !== undefined && prior >= count) {
      // Rejoining a merged group must not overwrite its original team.
      if (this.mergedSides?.count !== count) this.mergedSides = { count, assignments: new Map() }
      side = this.mergedSides.assignments.get(prior) ?? smallestSide(teams, players)
      this.mergedSides.assignments.set(prior, side)
    } else if (count > 1) member.side = side
    else side = 0
    player.team = teams[side]?.id ?? null
  }

  private reset(note: string, result: Room['result'] = null) {
    if (this.room.publicServer) this.room.publicServer.rotating = false
    this.cancelAdvance()
    this.stopMatch()
    const room = this.room, over = room.phase !== 'lobby'
    room.phase = 'lobby'
    room.match = null
    delete room.computerPlayers
    delete room.practice
    room.ready = []
    room.readyUp = []
    room.downloads = {}
    room.scores = {}
    room.teamScores = {}
    room.startedAt = null
    room.result = result
    room.note = note
    if (room.publicServer) delete room.publicServer.interrupted
    if (room.publicServer?.waiting.length) {
      const { players, seats, publicServer } = room
      for (const id of publicServer.waiting) {
        this.join(players.find(p => p.id === id)!)
        seats.push(id)
      }
      publicServer.waiting = []
    }
    if (result) this.nextRound()
    else if (over) this.fill()
  }

  /** The connected friends who wait for a place, and the longest wait first. Every change of the room keeps that order up to date. */
  private waiting() {
    const { players, seats, sittingOut } = this.room
    const now = players.map(({ id }) => id).filter(id => !seats.includes(id) && !sittingOut.includes(id))
    this.line = this.line.filter(id => now.includes(id)).concat(now.filter(id => !this.line.includes(id)))
    return this.line.filter(id => this.members.get(id)!.peer)
  }

  /** A place that is open before the launch goes to whoever waits longest. Says whether somebody did. An open server gives its places by reservation. */
  private fill() {
    const { room, selected } = this
    if (!selected || room.phase !== 'lobby' || room.publicServer) return false
    const waiting = this.waiting().slice(0, Math.max(0, selected.map.maxPlayers - room.seats.length))
    for (const id of waiting) {
      this.join(room.players.find(player => player.id === id)!)
      room.seats.push(id)
    }
    return waiting.length > 0
  }

  private launch() {
    this.reset('')
    const { modeId, gameSettings, mapSettings, teamPolicy } = this.room
    const players = seatedPlayers(this.room)
    const { game, map } = this.selected!
    const { teams } = map
    // The party leader can organise a match without playing. Games always receive a participating captain.
    const hostId = this.room.seats.includes(this.room.hostId) ? this.room.hostId : players[0].id
    if (teamPolicy === 'shuffle' && teams.length > 1) {
      drawTeams(players, teams)
      for (const p of players) this.members.get(p.id)!.side = teams.findIndex(t => t.id === p.team)
    }
    this.room.match = structuredClone({
      id: randomUUID(), hostId, players, gameId: game.id, mapId: map.id, ...(modeId && { modeId }), gameSettings, mapSettings
    })
    this.room.phase = 'loading'
    const maxBytes = game.coreBytes + Math.min(map.bytes, Number.MAX_SAFE_INTEGER - game.coreBytes)
    for (const id of this.room.seats) this.loadingSeats.set(id, new LoadingSeat(maxBytes, this.timedOut))
  }

  private readonly timedOut = () => {
    this.reset('The game took too long to load. Try starting again.')
    this.broadcast()
  }

  private stopLoading() {
    for (const seat of this.loadingSeats.values()) seat.stop()
    this.loadingSeats.clear()
    clearTimeout(this.starting)
    this.cancelLoadingNotice()
    delete this.room.loading
  }

  private cancelLoadingNotice() {
    clearTimeout(this.loadingNotice)
    this.loadingNotice = undefined
  }

  private progress(id: string, command: LoadingCommand) {
    const report = this.loadingSeats.get(id)?.progress(this.room.loading?.[id], command)
    if (!report) return
    const reports = this.room.loading ??= {}
    reports[id] = report
    // Share one timer across both stages and all seats. A burst cannot postpone delivery.
    this.loadingNotice ??= setTimeout(() => this.broadcastLoading(), 1000)
  }

  private tryStart() {
    const { match, ready, seats, disconnected } = this.room
    if (!match || ready.length !== seats.length || disconnected.some(id => seats.includes(id)) || this.dispatch) return
    this.dispatch = this.host.open(match, report => {
      if (this.room.match?.id === match.id) this.report(report)
    }, this.room.hostId)
    if (!this.dispatch) this.reset('The host is running too many games. Try again after a round ends.')
  }

  private report(event: Report) {
    const room = this.room
    const match = room.match!
    const { map, game } = this.selected!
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
        for (const id of room.disconnected) if (room.seats.includes(id)) this.dispatch!({ type: 'disconnect', id })
        break
      case 'spectators': {
        if (!this.header || !this.viewers.size) return
        const bytes = packet(this.header, event.payload)
        for (const id of this.viewers) this.members.get(id)?.peer?.write(bytes)
        return
      }
      case 'data': {
        if (!this.header) return
        const bytes = packet(this.header, event.payload)
        if (event.playerId !== undefined) {
          if (room.seats.includes(event.playerId)) this.members.get(event.playerId)?.peer?.write(bytes)
        } else for (const id of room.seats) this.members.get(id)?.peer?.write(bytes)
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
          // A fresh queue entry or rematch can reuse these rules for the rest of this party.
          // The match is a snapshot. Later edits must leave its result and these defaults alone.
          if (game.settings.length) this.playedGames.set(game, match.gameSettings)
          if (map.settings.length) this.playedMaps.set(rulesKey(match), match.mapSettings)
          this.reset('', result)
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
    if (!this.header || !this.room.seats.includes(id)) return
    const payload = readPacket(this.header, bytes, inputLimit)
    if (payload) this.dispatch?.({ type: 'input', id, payload, rttMs })
  }

  act(id: string, command: Action): ErrorEvent | undefined {
    const room = this.room
    const { players, hostId, phase } = room
    const player = players.find(p => p.id === id)
    if (!player) return
    if (isVisitCommand(command)) {
      if (!this.visits) return error('Public server visits are unavailable here.')
      const problem = this.visits.act(id, command)
      return problem ? error(problem) : undefined
    }
    if (command.type === 'spectate') {
      if (command.expected !== undefined && command.expected !== (room.match?.id ?? room.queue[0]?.id)) {
        return error('The selection changed. Check the lobby and try again.')
      }
      if (!this.canSpectate()) return error('This game does not offer a spectator view.')
      if (room.spectators.includes(id) === command.spectating) return
      if (command.spectating) {
        if (room.seats.includes(id)) {
          if (phase !== 'lobby') return error('Finish this round before watching.', 'in-progress')
          this.cancelAdvance(playersChanged)
          room.seats = room.seats.filter(p => p !== id)
          this.clearReady(id)
          player.team = null
        }
        if (!room.sittingOut.includes(id)) room.sittingOut.push(id)
        if (room.publicServer) room.publicServer.waiting = room.publicServer.waiting.filter(p => p !== id)
        room.spectators.push(id)
        this.fill()
      } else {
        this.watch(id, false)
        room.spectators = room.spectators.filter(p => p !== id)
      }
      this.publishChanges()
      return
    }
    if (command.type === 'watching') {
      if (phase === 'playing' && command.matchId === room.match?.id && room.spectators.includes(id)) {
        this.watch(id, command.active)
      }
      return
    }
    if ('matchId' in command) {
      if (phase !== 'loading' || command.matchId !== room.match?.id || !room.seats.includes(id)) return
      if (command.type === 'progress' || command.type === 'preparing') {
        this.progress(id, command)
        return
      }
      if (command.type === 'failed') this.reset(`${player.name} could not load the game.`)
      else {
        if (room.ready.includes(id)) return
        if (room.loading) {
          delete room.loading[id]
          if (!Object.keys(room.loading).length) delete room.loading
        }
        this.loadingSeats.get(id)!.stop()
        this.loadingSeats.delete(id)
        room.ready.push(id)
        // All ready seats must still be connected at the same time for the worker to start.
        if (!this.loadingSeats.size) this.starting = setTimeout(this.timedOut, loadingIdleMs)
        this.tryStart()
        this.broadcastLoading()
        return
      }
      this.broadcast()
      return
    }
    if (command.type === 'download' || command.type === 'ready-up') {
      // These advisory reports often cross a selection change or a launch.
      if (phase !== 'lobby' || !this.selected) return
      if (command.type === 'ready-up') {
        if (id === hostId || !room.seats.includes(id)) return
        if (command.expected !== undefined && command.expected !== selectionKey(room, command)) return
        if (room.readyUp.includes(id) === command.ready) return
        if (command.ready) room.readyUp.push(id)
        else this.clearReady(id)
      } else {
        if (command.gameId !== room.gameId || command.mapId !== room.mapId) return
        const before = room.downloads[id], next = command.status
        if (before === next || typeof before === 'object' && typeof next === 'object' && before.percent === next.percent) return
        room.downloads[id] = next
        if (typeof next === 'object') {
          // A whole lobby can download together. Let a role change or
          // completion publish the latest percentages sooner if needed.
          this.downloadNotice ??= setTimeout(() => this.broadcast(), 1000)
          return
        }
      }
      // One display update for the party, even if everyone downloads at once.
      this.pending ??= setTimeout(() => this.broadcast(), Math.max(100, Math.ceil(this.nextUpdate - performance.now())))
      return
    }
    if (room.publicServer && (command.type === 'select' || command.type === 'mode' || command.type === 'auto-next' ||
        command.type === 'queue-add' || command.type === 'queue-move' || command.type === 'queue-remove')) {
      return error('The rotation is fixed while the server is public.')
    }
    if (command.type === 'queue-add' || command.type === 'queue-move' || command.type === 'queue-remove') {
      const previous = room.queue[0]
      const problem = editQueue(this.catalog, room, player, command)
      if (problem) return error(problem)
      if (room.queue[0] !== previous) {
        if (previous && room.queue.includes(previous)) {
          this.deferred.set(previous, { game: { ...room.gameSettings }, map: { ...room.mapSettings }, modeId: room.modeId })
        }
        this.applyHead()
      }
      this.publishChanges()
      // Combine edits from the whole party even for a small room.
      this.nextUpdate = Math.max(this.nextUpdate, performance.now() + 40)
      return
    }
    if (command.type === 'auto-next') {
      if (id !== hostId) return error('Only the host can do that.')
      if (room.autoNext === command.enabled) return
      room.autoNext = command.enabled
      if (!room.autoNext) this.cancelAdvance()
      this.publishChanges()
      return
    }
    const personal = command.type === 'rename' ||
      (command.type === 'team' || command.type === 'seat') && (command.playerId ?? id) === id ||
      command.type === 'setting' && command.scope === 'player'
    if (!personal && id !== hostId) return error('Only the host can do that.')
    // Whoever has no place can settle during a round whether they want the next one.
    const aside = command.type === 'seat' && command.playerId === undefined && !room.seats.includes(id) &&
      (!room.publicServer || command.wait)
    if (command.type !== 'return' && command.type !== 'remove' && !aside && phase !== 'lobby') return error('Return to the lobby first.', 'in-progress')
    if ('expected' in command && command.expected !== undefined && command.expected !== selectionKey(room, command)) {
      return error('The selection changed. Check the lobby and try again.')
    }
    switch (command.type) {
      case 'select': {
        const { gameId, mapId } = command
        if (gameId === room.gameId && mapId === room.mapId) return
        if (!choice(this.catalog, gameId, mapId)) return error('That game or map is unavailable.')
        const head = entry(player, gameId, mapId)
        setMode(this.catalog, head, room.modePreference)
        room.queue[0] = head
        this.applyHead()
        break
      }
      case 'mode': {
        if (!this.selected) return error('Choose a game and map first.')
        const preference = command.modeId ?? undefined
        if (preference === room.modePreference) return
        if (preference !== undefined && !hasMode(this.catalog, preference)) return error('That mode is unavailable.')
        if (preference === undefined) delete room.modePreference
        else room.modePreference = preference
        for (const item of room.queue) setMode(this.catalog, item, preference)
        this.applyHead()
        break
      }
      case 'teams':
        if ((room.teamPolicy ?? 'default') === command.policy) return
        this.cancelAdvance()
        if (command.policy === 'default') delete room.teamPolicy
        else room.teamPolicy = command.policy
        break
      case 'setting': {
        if (!this.selected) return error('Choose a game and map first.')
        const { game, map } = this.selected
        const [fields, settings] = command.scope === 'game' ? [game.settings, room.gameSettings] :
          command.scope === 'map' ? [map.settings, room.mapSettings] : [game.playerSettings, player.settings]
        const field = fields.find(f => f.id === command.id)
        if (!field || !accepts(field, command.value)) return error('Choose a valid setting.')
        if (settings[field.id] === command.value) return
        if (command.scope !== 'player') this.cancelAdvance()
        settings[field.id] = command.value
        this.publishChanges()
        return
      }
      case 'rename': {
        if (room.publicServer) return error('Choose your public name before joining the server.')
        const name = command.name.trim()
        if (!validName(name)) return badName
        if (player.name === name) return
        this.visits?.cancelProposal()
        player.name = name
        this.publishChanges()
        return
      }
      case 'seat':
      case 'team': {
        if (!this.selected) return error('Choose a game and map first.')
        const { map } = this.selected
        const target = command.playerId !== undefined
          ? players.find(p => p.id === command.playerId) : player
        if (!target) return error('Choose a player in this party.')
        const member = this.members.get(target.id)!
        const seated = room.seats.includes(target.id), out = room.sittingOut.includes(target.id)
        if (command.type === 'seat' && !command.seated) {
          if (room.publicServer) return error('Nobody sits out on an open server. Leave to give up your place.')
          if (out) return
          // The host can take a place away. Whether somebody without one waits for the next is their own choice.
          if (!seated && id !== target.id) return error('That player has no place in this round.')
          room.sittingOut.push(target.id)
          if (seated) {
            this.cancelAdvance(playersChanged)
            room.seats = room.seats.filter(p => p !== target.id)
            this.clearReady(target.id)
            target.team = null
            this.fill()
          }
          this.publishChanges()
          return
        }
        if (!seated && command.type === 'team') return error(target === player ? 'Take a seat first.' : 'That player is sitting out.')
        if (room.publicServer?.watchOnly.includes(member.id)) return error('This visit is for watching only. Rejoin as a player when a place is free.')
        if (id !== target.id && room.spectators.includes(target.id)) return error('Ask the spectator to take a seat first.')
        if (!seated && room.publicServer && room.seats.length + room.publicServer.waiting.length >= room.publicServer.places) return error('This rotation has no open seats.')
        if (!seated && (phase !== 'lobby' || room.seats.length >= map.maxPlayers)) {
          if (command.type !== 'seat' || !command.wait || !out || room.spectators.includes(id)) {
            return phase === 'lobby' ? error('This map has no open seats.') : error('Return to the lobby first.', 'in-progress')
          }
          // A public place is reserved now. Private parties fill places in order when they open.
          if (room.publicServer) room.publicServer.waiting.push(id)
          room.sittingOut = room.sittingOut.filter(p => p !== id)
          this.publishChanges()
          return
        }
        if (command.team !== undefined) {
          if (room.teamPolicy === 'shuffle') return error('Teams will be drawn when the match starts.')
          const side = map.teams.findIndex(t => t.id === command.team)
          if (side < 0) return error('Choose a team on this map.')
          if (target.team === command.team) return
          // A single co-op side is compulsory and says nothing about a
          // player's preferred group on a competitive map.
          if (map.teams.length > 1) member.side = side
          target.team = command.team
        } else if (seated) return
        else this.join(target)
        this.cancelAdvance(playersChanged)
        if (!seated) {
          room.sittingOut = room.sittingOut.filter(p => p !== target.id)
          room.spectators = room.spectators.filter(p => p !== target.id)
          room.seats.push(target.id)
        }
        this.publishChanges()
        return
      }
      case 'remove': {
        const member = this.members.get(command.playerId)
        if (!member || member.id === id) return error('Choose another player in this room.')
        if (room.publicServer && !member.ban?.()) return error('The server could not block this player.')
        member.peer?.write(error(room.publicServer ? 'The host blocked you from this server.' : 'The host removed you from the room.', 'removed'))
        member.peer?.close(4002)
        this.remove(member)
        return
      }
      case 'launch': {
        if (!this.selected) return error('Choose a game and map first.')
        const reason = launchBlocker(room, this.selected.map)
        if (reason) return error(reason)
        if (!this.seatsCanLoad()) return error('Turn on “Open to your network” on the hosting computer so friends can load the game.')
        this.launch()
        break
      }
      case 'return':
        // The game can finish while the host's End match command is in flight.
        if (command.roundId !== undefined &&
            command.roundId !== (room.match?.id ?? room.result?.match.id ?? room.publicServer?.interrupted)) return
        if (phase === 'lobby') {
          if (room.advanceAt === undefined && !room.publicServer?.rotating) return
          if (room.publicServer) {
            room.publicServer.rotating = false
            delete room.publicServer.interrupted
          }
          this.cancelAdvance()
          break
        }
        this.reset('')
        break
    }
    this.broadcast()
  }
}
