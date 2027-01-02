import { validListing } from '../../shared/directory'
import { validProposal } from '../../shared/proposal'
import {
  hasMode, preferredMode, statColumns, validSettings, type Setting, type Catalog, type Game, type MapDefinition
} from '../../sdk/catalog'
import {
  partyLimit, queueLimit, record, scoreRoster, selectionRules, stateLimit, tokenPattern, validName, validPercent, validResult,
  rotationPlaces, validDownload, validRoundInfo, validScores, validTeamPolicy,
  type ErrorEvent, type Match, type Notice, type Player, type Result, type Room, type Settings, type StateNotice
} from '../../shared/protocol'

const utf8 = new TextEncoder()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const errors = ['room-not-found', 'room-full', 'in-progress', 'bad-name', 'version', 'removed', 'other']
const selectedFields = ['gameId', 'mapId', 'modeId', 'gameSettings', 'mapSettings', 'players', 'hostId']
const playerFields = new Set(['id', 'name', 'team', 'settings'])
const matchFields = new Set([...selectedFields, 'id'])
const scoreFields = ['match', 'scores', 'teamScores', 'computerPlayers', 'practice']
const resultFields = new Set([...scoreFields, 'winner', 'stats'])
const loadingFields = new Set(['type', 'base', 'ready', 'loading', 'ping'])
const liveFields = new Set(['type', 'base', 'ping', 'scores', 'teamScores'])
const queueFields = new Set(['id', 'gameId', 'mapId', 'modeId', 'addedBy', 'addedById'])
const roomFields = new Set([...selectedFields, ...scoreFields, 'code', 'phase', 'ready', 'loading', 'disconnected', 'ping',
  'startedAt', 'result', 'note', 'modePreference', 'teamPolicy', 'seats', 'spectators', 'sittingOut', 'queue', 'autoNext', 'advanceAt', 'readyUp', 'downloads',
  'publicServer', 'proposal', 'visiting'])

function only(value: Record<string, unknown>, fields: Set<string>) {
  return Object.keys(value).every(key => fields.has(key))
}

function sameSettings(a: Settings, b: Settings) {
  // Both objects have already passed the same catalog schema.
  return Object.keys(a).every(key => a[key] === b[key])
}

function validRoster(players: unknown, game: Game | undefined, map: MapDefinition | undefined, max: number,
                     seats?: string[]): players is Player[] {
  return Array.isArray(players) && players.length > 0 && players.length <= max &&
    players.every(p => record(p) && only(p, playerFields) && typeof p.id === 'string' && uuid.test(p.id) &&
      typeof p.name === 'string' && validName(p.name) &&
      (map?.teams.length && (!seats || seats.includes(p.id)) ? map.teams.some(team => team.id === p.team) : p.team === null) &&
      validSettings(game?.playerSettings ?? [], p.settings)) &&
    new Set(players.map(p => p.id)).size === players.length
}

function selection(catalog: Catalog, value: Record<string, unknown>) {
  const rules = selectionRules(catalog, value)
  if (rules && validSettings(rules.game.settings, value.gameSettings) &&
      validSettings(rules.map.settings, value.mapSettings)) return rules
}

function validMatch(catalog: Catalog, value: unknown): value is Match {
  if (!record(value) || !only(value, matchFields) || typeof value.id !== 'string' || !uuid.test(value.id)) return false
  const selected = selection(catalog, value)
  if (!selected) return false
  const { game, map } = selected
  return validRoster(value.players, game, map, map.maxPlayers) &&
    value.players.length >= map.minPlayers && value.players.some(p => p.id === value.hostId)
}

function resultFits(catalog: Catalog, value: unknown): value is Result {
  if (!record(value) || !only(value, resultFields) || !validMatch(catalog, value.match)) return false
  const { game, map } = selectionRules(catalog, value.match)!
  return validResult(value as unknown as Result, game, map)
}

function validQueue(catalog: Catalog, value: Record<string, unknown>, preference?: string) {
  const { queue, autoNext, advanceAt } = value
  if (!Array.isArray(queue) || queue.length > queueLimit || typeof autoNext !== 'boolean') return false
  if (advanceAt !== undefined && (!autoNext || value.phase !== 'lobby' || !queue.length ||
      !value.result && !(record(value.publicServer) && value.publicServer.interrupted) ||
      typeof advanceAt !== 'number' || !Number.isSafeInteger(advanceAt) || advanceAt < 0)) return false
  const seen = new Set<string>()
  for (const item of queue) {
    if (!record(item) || !only(item, queueFields) || typeof item.id !== 'string' || !uuid.test(item.id) ||
        seen.has(item.id) || typeof item.addedById !== 'string' || !uuid.test(item.addedById) ||
        typeof item.addedBy !== 'string' || !validName(item.addedBy)) return false
    const rules = selectionRules(catalog, item)
    if (!rules || item.modeId !== preferredMode(rules.original, preference)) return false
    seen.add(item.id)
  }
  const head = queue[0]
  return head?.gameId === value.gameId && head?.mapId === value.mapId && head?.modeId === value.modeId
}

function validRoom(catalog: Catalog, value: unknown, selfId: string): value is Room {
  if (!record(value) || !only(value, roomFields) || typeof value.code !== 'string' || !/^[A-Z0-9]{8}$/.test(value.code) ||
      typeof value.note !== 'string' || value.note.length > 512) return false
  const { modePreference, teamPolicy, seats, spectators, sittingOut } = value
  if (!Array.isArray(seats) || seats.length > partyLimit) return false
  if (modePreference !== undefined && (typeof modePreference !== 'string' || !hasMode(catalog, modePreference))) return false
  if (!validQueue(catalog, value, modePreference)) return false
  const selected = selection(catalog, value)
  if (selected) {
    if (seats.length > selected.map.maxPlayers) return false
  } else if (value.gameId !== undefined || value.mapId !== undefined || value.modeId !== undefined ||
      seats.length || !validSettings([], value.gameSettings) || !validSettings([], value.mapSettings)) return false
  if (teamPolicy !== undefined && !validTeamPolicy(teamPolicy)) return false
  const { players, hostId, match, phase, ready, disconnected, ping, scores, teamScores, startedAt, result } = value
  const info = { computerPlayers: value.computerPlayers, practice: value.practice }
  if (phase !== 'playing' && (info.computerPlayers !== undefined || info.practice !== undefined)) return false
  if (!validRoster(players, selected?.game, selected?.map, partyLimit, seats)) return false
  const ids = new Set(players.map(p => p.id))
  const subset = (list: unknown): list is string[] => Array.isArray(list) && list.length <= ids.size &&
    new Set(list).size === list.length && list.every(id => ids.has(id))
  if (!ids.has(selfId) || typeof hostId !== 'string' || !ids.has(hostId) ||
      !subset(seats) || !subset(disconnected) || disconnected.includes(selfId) ||
      !subset(sittingOut) || sittingOut.some(id => seats.includes(id)) ||
      !subset(spectators) || spectators.some(id => seats.includes(id) || !sittingOut.includes(id)) ||
      spectators.length > 0 && selected?.game.spectators !== true ||
      !subset(ready) || ready.some(id => !seats.includes(id)) ||
      !record(ping) || Object.keys(ping).length !== ids.size || !Object.entries(ping).every(([id, n]) =>
        ids.has(id) && (n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)))) return false
  const server = value.publicServer
  const { proposal, visiting } = value
  if (proposal !== undefined || visiting !== undefined) {
    if (server !== undefined || phase !== 'lobby' || value.advanceAt !== undefined) return false
    if (proposal !== undefined) {
      if (visiting !== undefined || !validProposal(catalog, proposal, [...ids])) return false
    } else if (!record(visiting) || Object.keys(visiting).length !== 3 ||
        typeof visiting.id !== 'string' || !uuid.test(visiting.id) || !validListing(catalog, visiting.server) ||
        !subset(visiting.members) || !visiting.members.length) return false
  }
  if (server !== undefined) {
    if (!selected || !value.autoNext || !record(server) ||
        Object.keys(server).length !== (server.interrupted === undefined ? 5 : 6) ||
        typeof server.rotating !== 'boolean' || server.rotating && (phase !== 'lobby' || !result && !server.interrupted) ||
        !server.rotating && value.advanceAt !== undefined ||
        server.interrupted !== undefined && (!server.rotating || result !== null ||
          typeof server.interrupted !== 'string' || !uuid.test(server.interrupted)) ||
        typeof server.id !== 'string' || !/^[0-9a-f]{32}$/.test(server.id) ||
        !Array.isArray(value.queue) || !server.places || server.places !== rotationPlaces(catalog, value.queue) ||
        !subset(server.waiting) || !subset(server.watchOnly)) return false
    const { waiting, watchOnly } = server
    // Everyone has one role: a place now, a place in the next round, or none.
    if (waiting.some(id => seats.includes(id) || sittingOut.includes(id)) ||
        seats.length + waiting.length + sittingOut.length !== players.length ||
        watchOnly.some(id => id === hostId || !sittingOut.includes(id)) ||
        phase === 'lobby' && waiting.length || seats.length + waiting.length > server.places) return false
  }
  const { readyUp, downloads } = value
  if (!subset(readyUp) || readyUp.some(id => id === hostId || !seats.includes(id) || disconnected.includes(id)) ||
      !record(downloads) || !Object.entries(downloads).every(([id, status]) =>
        ids.has(id) && !disconnected.includes(id) && validDownload(status))) return false
  if ((!selected || phase !== 'lobby') && (readyUp.length || Object.keys(downloads).length)) return false
  if (value.loading !== undefined) {
    if (phase !== 'loading' || !record(value.loading) || !Object.entries(value.loading).every(([id, report]) =>
      seats.includes(id) && !ready.includes(id) && record(report) && Object.keys(report).length === 2 &&
      (report.step === 'download' || report.step === 'prepare') && validPercent(report.percent))) return false
  }
  if (phase === 'lobby') {
    return match === null && startedAt === null && ready.length === 0 &&
      validScores(scores, []) && validScores(teamScores, []) && (result === null || resultFits(catalog, result))
  }
  if (!selected || !validMatch(catalog, match)) return false
  const { game, map } = selected
  const remaining = match.players.filter(p => ids.has(p.id))
  if (remaining.length !== seats.length || seats.length < map.minPlayers ||
      !remaining.every((p, index) => p.id === seats[index]) ||
      match.gameId !== game.id || match.mapId !== map.id ||
      match.modeId !== value.modeId || result !== null ||
      !sameSettings(match.gameSettings, value.gameSettings as Settings) ||
      !sameSettings(match.mapSettings, value.mapSettings as Settings) ||
      !remaining.every(m => players.some(p => m.id === p.id && p.team === m.team && p.name === m.name &&
        sameSettings(p.settings, m.settings))) ||
      !validRoundInfo(info, match, map) ||
      !validScores(scores, scoreRoster(match, info)) || !validScores(teamScores, map.teams)) return false
  if (teamPolicy === 'shuffle' && map.teams.length > 1) {
    const sizes = map.teams.map(t => match.players.filter(p => p.team === t.id).length)
    if (Math.max(...sizes) - Math.min(...sizes) > 1) return false
  }
  if (phase === 'loading') return startedAt === null && seats.length === match.players.length &&
    match.hostId === (seats.includes(hostId) ? hostId : seats[0]) &&
    !Object.keys(scores).length && !Object.keys(teamScores).length
  return phase === 'playing' && ready.length === seats.length && Number.isSafeInteger(startedAt)
}

/** One reader per socket. An interrupted or replaced connection needs a full
 * room again. Keep the reference separate from objects handed to the app. */
export function noticeReader(catalog: Catalog) {
  let base: StateNotice | undefined
  return (text: string): Notice | null => {
    const event = readNotice(catalog, text, base)
    if (!event || event.type === 'session') base = undefined
    if (event?.type !== 'state') return event
    base = event.base ? event : undefined
    return { type: 'state', selfId: event.selfId, room: base ? structuredClone(event.room) : event.room }
  }
}

function column(keys: { id: string }[], values: unknown, keepNull = false) {
  if (!Array.isArray(values) || values.length !== keys.length) return
  return Object.fromEntries(keys.flatMap(({ id }, i) => keepNull || values[i] !== null ? [[id, values[i]]] : []))
}

function settings(fields: Setting[], values: unknown) {
  if (!Array.isArray(values) || values.length !== fields.length) return null
  return Object.fromEntries(fields.map((field, i) => {
    const value = values[i]
    if (field.kind !== 'choice') return [field.id, value]
    return [field.id, Number.isInteger(value) ? field.options[value]?.value : undefined]
  }))
}

// Expand only the received JSON, before ordinary state validation. Neither the
// catalog nor the preceding notice supplies any of the player's selections.
function expand(catalog: Catalog, room: unknown) {
  function roster(selection: unknown) {
    if (!record(selection)) return
    const rules = selectionRules(catalog, selection)
    const { players } = selection
    if (!rules || !Array.isArray(players) || players.length > partyLimit) return
    const { game, map } = rules
    selection.gameSettings = settings(game.settings, selection.gameSettings)
    selection.mapSettings = settings(map.settings, selection.mapSettings)
    for (const player of players) {
      if (!record(player)) return
      player.settings = settings(game.playerSettings, player.settings)
    }
    return statColumns(game, map)
  }

  if (!record(room) || (room.gameId !== undefined && !roster(room)) || (room.match !== null && !roster(room.match))) return false
  const { players, seats } = room
  if (!Array.isArray(players) || players.length > partyLimit ||
      !players.every(p => record(p) && typeof p.id === 'string' && uuid.test(p.id)) ||
      !Array.isArray(seats) || seats.length > partyLimit) return false
  room.seats = seats.map(i => Number.isInteger(i) ? players[i]?.id : null)
  room.ping = column(players, room.ping, true)
  if (room.result === null) return true
  if (!record(room.result)) return false
  const columns = roster(room.result.match)
  if (!columns) return false
  const rows = room.result.stats
  if (rows !== undefined) {
    if (!record(rows) || Object.keys(rows).length > partyLimit) return false
    for (const [id, row] of Object.entries(rows)) {
      const scores = column(columns, row)
      if (!scores) return false
      rows[id] = scores
    }
  }
  return true
}

/** A desktop guest may connect to another person's server. Validate before touching UI or game state. */
export function readNotice(catalog: Catalog, text: string, base?: StateNotice): Notice | null {
  if (text.length > stateLimit || utf8.encode(text).length > stateLimit) return null
  let value: unknown
  try { value = JSON.parse(text) } catch { return null }
  if (!record(value)) return null
  switch (value.type) {
    case 'pulse': return { type: 'pulse' }
    case 'visit':
      if (Object.keys(value).length === 4 && typeof value.id === 'string' && uuid.test(value.id) &&
          typeof value.request === 'number' && Number.isSafeInteger(value.request) && value.request >= 0 &&
          typeof value.ticket === 'string' && tokenPattern.test(value.ticket)) {
        return { type: 'visit', id: value.id, request: value.request, ticket: value.ticket }
      }
      return null
    case 'session':
      if (typeof value.token === 'string' && tokenPattern.test(value.token)) {
        return { type: 'session', token: value.token }
      }
      break
    case 'error':
      if (typeof value.code === 'string' && errors.includes(value.code) &&
          typeof value.message === 'string' && value.message.length <= 512) {
        return { type: 'error', code: value.code as ErrorEvent['code'], message: value.message }
      }
      break
    case 'columns':
    case 'state':
      if (value.type === 'columns' && !expand(catalog, value.room)) return null
      if (typeof value.selfId === 'string' && validRoom(catalog, value.room, value.selfId)) {
        if (value.base === undefined) return { type: 'state', selfId: value.selfId, room: value.room }
        if (value.room.match && typeof value.base === 'string' && uuid.test(value.base)) {
          return { type: 'state', selfId: value.selfId, room: value.room, base: value.base }
        }
      }
      break
    case 'loading': {
      if (!base?.base || base.base !== value.base || !only(value, loadingFields) ||
          base.room.phase !== 'loading' || !base.room.match) return null
      const { selfId, room } = base
      if (!Array.isArray(value.ready) || value.ready.length > room.players.length) return null
      const reports = column(room.players, value.loading)
      if (!reports) return null
      const update = {
        ...room,
        ping: column(room.players, value.ping, true),
        ready: value.ready.map(i => Number.isInteger(i) ? room.players[i]?.id : null)
      }
      delete update.loading
      if (Object.keys(reports).length) update.loading = reports
      return validRoom(catalog, update, selfId) ? { type: 'state', selfId, room: update, base: base.base } : null
    }
    case 'live': {
      if (!base?.base || base.base !== value.base || !only(value, liveFields) ||
          base.room.phase !== 'playing' || !base.room.match) return null
      const { selfId, room } = base
      const selected = selection(catalog, { ...room })
      if (!selected) return null
      const update = {
        ...room,
        ping: column(room.players, value.ping, true),
        scores: column(scoreRoster(base.room.match, room), value.scores),
        teamScores: column(selected.map.teams, value.teamScores)
      }
      return validRoom(catalog, update, selfId) ? { type: 'state', selfId, room: update, base: base.base } : null
    }
  }
  return null
}
