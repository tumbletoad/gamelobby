import type { ComputerPlayer } from '../sdk/authority'
import { resolveMode, statColumns, type Catalog, type Game, type MapDefinition, type Match,
  type Player, type Scores, type Selection, type Settings, type Value } from '../sdk/catalog.ts'
import type { ServerListing } from './directory'
import type { Proposal, ProposalAnswer } from './proposal'
export type { ComputerPlayer, Match, Player, Scores, Selection, Settings, Value }

/** Declared by the authority once. Computers never occupy seats or acquire profiles. */
export interface RoundInfo {
  computerPlayers?: ComputerPlayer[]
  practice?: boolean
}

export interface Result extends RoundInfo {
  match: Match
  scores: Scores
  teamScores: Scores
  /** A human, computer or team ID. Draws and practice rounds have no winner. */
  winner: string | null
  stats?: Record<string, Scores>
}

export type TeamPolicy = 'default' | 'keep' | 'shuffle'

export function validTeamPolicy(value: unknown): value is TeamPolicy {
  return value === 'default' || value === 'keep' || value === 'shuffle'
}

export const queueLimit = 32
export const advanceDelay = 10_000

/** A missing report means the device has not checked yet. */
export type DownloadStatus = 'missing' | 'ready' | { percent: number }

export function validDownload(value: unknown): value is DownloadStatus {
  return value === 'missing' || value === 'ready' ||
    record(value) && Object.keys(value).length === 1 && validPercent(value.percent)
}

export interface QueueEntry {
  id: string
  gameId: string
  mapId: string
  modeId?: string
  /** Credit survives a rename or departure. Only the server assigns these fields. */
  addedBy: string
  addedById: string
}

export type VisitCommand =
  | { type: 'propose'; server: ServerListing }
  | { type: 'answer'; id: string; choice: ProposalAnswer['choice']; request?: number }
  | { type: 'cancel-proposal' | 'confirm'; id: string }
  | { type: 'back'; id: string; all?: true }

export type QueueEdit =
  | { type: 'queue-add'; gameId: string; mapId: string; position: 'front' | 'end' }
  | { type: 'queue-remove'; id: string }
  | { type: 'queue-move'; id: string; beforeId: string | null }

export interface Room extends Omit<Selection, 'gameId' | 'mapId'>, RoundInfo {
  proposal?: Proposal
  visiting?: { id: string; server: ServerListing; members: string[] }
  /** Both absent until the first choice. The SDK only sees a complete Selection. */
  gameId?: string
  mapId?: string
  code: string
  hostId: string
  /** Public attendees use a separate room. Waiting visitors have places reserved for the next round. */
  publicServer?: { id: string; places: number; waiting: string[]; watchOnly: string[]; rotating: boolean; interrupted?: string }
  /** The party can prefer a mode that this map does not offer. Only modeId enters a match. */
  modePreference?: string
  teamPolicy?: TeamPolicy
  /** The first entry is the selection, including during loading and play. */
  queue: QueueEntry[]
  autoNext: boolean
  /** Host Unix time in milliseconds. Only the server starts the next match. */
  advanceAt?: number
  players: Player[]
  /** Party member IDs in play order. Only these members take part in the round. */
  seats: string[]
  /** Watching is opt-in. These members never appear in the active match roster. */
  spectators: string[]
  /** Chose not to play. No map gives them a place until they ask for one. Somebody without a place who is not here waits for it. */
  sittingOut: string[]
  /** Voluntary lobby signals. Neither can satisfy the match's loading barrier. */
  readyUp: string[]
  downloads: Record<string, DownloadStatus>
  phase: 'lobby' | 'loading' | 'playing'
  match: Match | null
  ready: string[]
  /** Only unfinished seats that have reported. Neither stage replaces ready. */
  loading?: Record<string, LoadingReport>
  disconnected: string[]
  ping: Record<string, number | null>
  scores: Scores
  teamScores: Scores
  startedAt: number | null
  result: Result | null
  note: string
}

export type SelectedRoom = Room & Selection

export function selectedRoom(room: Room): room is SelectedRoom {
  return room.gameId !== undefined && room.mapId !== undefined
}

export function seatedPlayers({ players, seats }: Room): Player[] {
  const byId = new Map(players.map(p => [p.id, p]))
  return seats.map(id => byId.get(id)!)
}

export type Command =
  | VisitCommand
  | { type: 'create'; name: string; gameId?: string; mapId?: string; settings?: Settings }
  | { type: 'join'; name: string; code: string; settings?: Settings; spectator?: true }
  | { type: 'select'; gameId: string; mapId: string; expected?: string }
  | QueueEdit
  | { type: 'auto-next'; enabled: boolean }
  | { type: 'ready-up'; ready: boolean; expected?: string }
  | { type: 'download'; gameId: string; mapId: string; status: DownloadStatus }
  | { type: 'mode'; modeId: string | null }
  | { type: 'teams'; policy: TeamPolicy }
  | { type: 'setting'; scope: 'game' | 'map' | 'player'; id: string; value: Value; expected?: string }
  | { type: 'rename'; name: string }
  | { type: 'remove'; playerId: string }
  /** Only for somebody who has a seat. The host can name another player. */
  | { type: 'team'; team: string; playerId?: string; expected?: string }
  /** With `wait` a member who sits out takes the next place there is. Without it a full map refuses. */
  | { type: 'seat'; seated: boolean; wait?: true; playerId?: string; team?: string; expected?: string }
  | { type: 'spectate'; spectating: boolean; expected?: string }
  | { type: 'watching'; matchId: string; active: boolean }
  | { type: 'launch'; expected?: string }
  | { type: 'return'; roundId?: string }
  | { type: 'leave' }
  /** Cumulative decoded bytes of distinct files, private to the room service. Only verification sends 100. */
  | { type: 'progress'; matchId: string; percent: number; received?: number }
  | { type: 'preparing'; matchId: string; percent: number }
  | { type: 'ready'; matchId: string }
  | { type: 'failed'; matchId: string }
  | { type: 'data'; matchId: string; payload: Uint8Array }

export interface LoadingReport {
  step: 'download' | 'prepare'
  percent: number
}

export type LoadingCommand = Extract<Command, { percent: number }>

export function loadingReport(command: LoadingCommand): LoadingReport {
  return { step: command.type === 'progress' ? 'download' : 'prepare', percent: command.percent }
}

/** Other clients see only the stage and whole percent. A reconnect may need
 * to repeat a byte count because that public report cannot acknowledge it. */
export function advancesLoading(previous: LoadingReport | undefined, next: LoadingCommand, received = 0) {
  if (next.type === 'preparing') return previous?.step !== 'prepare' || next.percent > previous.percent
  if (previous?.step === 'prepare' || next.percent < (previous?.percent ?? 0)) return false
  if (next.received !== undefined) return next.received > received
  if (received && next.percent < 100) return false
  return !previous || next.percent > previous.percent
}

export interface ErrorEvent {
  type: 'error'
  code: 'room-not-found' | 'room-full' | 'in-progress' | 'bad-name' | 'version' | 'removed' | 'other'
  message: string
}

export interface DataEvent {
  type: 'data'
  matchId: string
  sender: 'server'
  payload: Uint8Array
}

export type Event =
  | { type: 'state'; selfId: string; room: Room }
  | ErrorEvent
  | DataEvent

// These messages stay inside the transport. The app and game never receive a seat credential.
export type Control = Exclude<Command, { type: 'data' }> | { type: 'resume'; token: string } | { type: 'session-ack' }
export type StateNotice = Extract<Event, { type: 'state' }> & { base?: string }
export type Notice = StateNotice | ErrorEvent | { type: 'session'; token: string } | { type: 'pulse' }
  | { type: 'visit'; id: string; request: number; ticket: string }

/** All three columns replace their previous values. The last full playing
 * state fixes the order of current players, scoring players and map teams. */
export interface LiveNotice {
  type: 'live'
  base: string
  ping: (number | null)[]
  scores: (number | null)[]
  teamScores: (number | null)[]
}

/** Indexed by the players of a full loading state. All columns replace the previous values. */
export interface LoadingNotice {
  type: 'loading'
  base: string
  ready: number[]
  loading: (LoadingReport | null)[]
  ping: (number | null)[]
}

export const inputLimit = 16 * 1024
export const inputRate = 90
export const snapshotLimit = 64 * 1024
export const spectatorLimit = 16 * 1024
export const controlLimit = 16 * 1024
export const stateLimit = 256 * 1024
export const reconnectWindow = 15_000
export const loadingIdleMs = 120_000
export const loadingLimitMs = 600_000
export const revisionChanged = 'The host has updated. Reload GameLobby to join.'
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/

/** Refill against the monotonic clock. Short bursts accommodate uneven frame and packet delivery. */
export function allowance(perSecond: number, burst: number) {
  let tokens = burst
  let last = performance.now()
  return () => {
    const now = performance.now()
    tokens = Math.min(burst, tokens + (now - last) * perSecond / 1000)
    last = now
    if (tokens < 1) return false
    tokens--
    return true
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function validPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
}

export function validName(name: string): boolean {
  return name === name.trim() && /[^\s\p{Cf}]/u.test(name) && [...name].length <= 24 &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
}

/** The SDK admits up to 64 players. A party can also gather around a smaller game. */
export const partyLimit = 64
/** Internet invitations share a bounded pool of guest streams, independent of the selected map. */
export const guestLimit = 32

/** Reserve the same number of places on every map in a public rotation. */
export function rotationPlaces(catalog: Catalog, queue: readonly QueueEntry[]): number {
  if (!queue.length) return 0
  let minimum = 1, places = partyLimit
  for (const item of queue) {
    const rules = selectionRules(catalog, item)
    if (!rules) return 0
    places = Math.min(places, rules.map.maxPlayers)
    minimum = Math.max(minimum, rules.map.minPlayers)
  }
  return places < minimum ? 0 : places
}

/** A transmitted selection is exact, even when it belongs to a previous round. */
export function selectionRules(catalog: Catalog, value: { gameId?: unknown; mapId?: unknown; modeId?: unknown }) {
  if (value.modeId !== undefined && typeof value.modeId !== 'string') return
  const game = catalog.games.find(g => g.id === value.gameId)
  const original = game?.maps.find(m => m.id === value.mapId)
  if (!game || !original) return
  const map = resolveMode(original, value.modeId)
  if (map) return { game, map, original }
}

/** Only guard choices that depend on the rules the player saw. Catalog IDs cannot contain a slash. */
export function selectionKey(room: Pick<Room, 'gameId' | 'mapId' | 'modeId' | 'modePreference' | 'teamPolicy' | 'seats' | 'queue' | 'note'>,
                             command: Extract<Command, { type: 'select' | 'setting' | 'team' | 'seat' | 'launch' | 'ready-up' }>): string {
  const entry = room.queue[0]?.id ?? ''
  if (command.type === 'select') return entry
  if (command.type === 'ready-up') return room.modePreference ? entry + '/' + room.modePreference : entry
  const map = [room.gameId, room.mapId, room.modeId].join('/')
  if (command.type === 'setting') {
    if (command.scope === 'player') return room.gameId ?? ''
    return command.scope === 'game' ? entry : entry + '/' + map
  }
  if (command.type !== 'launch' && command.type !== 'seat') return map
  // Two players can take different open seats on the same turn. Only a
  // launch depends on exactly who the organizer saw in the match, and
  // on the note that comes when the party stops a countdown. The organizer's own
  // edits leave none, so a press that first ends one still launches.
  const rules = [map, room.teamPolicy ?? 'default']
  return (command.type === 'launch' ? rules.concat(entry, room.seats, room.note) : rules).join('/')
}

/** Shuffle assigns at launch. Maps that start with fewer players than sides fill them on their own. */
export function needsTeams(room: Room, map: MapDefinition) {
  return room.teamPolicy !== 'shuffle' && map.minPlayers >= map.teams.length
}

export function launchBlocker(room: Room, map: MapDefinition): string {
  if (room.proposal) return 'Cancel the server invitation before starting a round.'
  if (room.visiting) return 'Bring the party back from the server before starting a round.'
  const { disconnected } = room
  const players = seatedPlayers(room)
  const missing = map.minPlayers - players.length
  if (missing > 0) return `Needs ${missing} more ${missing === 1 ? 'player' : 'players'}.`
  if (players.length > map.maxPlayers) return `${map.name} holds up to ${map.maxPlayers} players.`
  const away = players.find(player => disconnected.includes(player.id))
  if (away) return `Waiting for ${away.name} to reconnect.`
  if (needsTeams(room, map) && map.teams.some(team => !players.some(p => p.team === team.id))) {
    return 'Each team needs a player.'
  }
  return ''
}

export function validScores(values: unknown, keys: { id: string }[]): values is Scores {
  return record(values) && Object.entries(values).every(([key, n]) =>
    keys.some(k => k.id === key) && Number.isFinite(n))
}

export function validRoundInfo(info: { computerPlayers?: unknown; practice?: unknown },
                               match: Match, map: MapDefinition): info is RoundInfo {
  const { computerPlayers, practice } = info
  if (practice !== undefined && typeof practice !== 'boolean') return false
  if (computerPlayers === undefined) return true
  if (!Array.isArray(computerPlayers) || match.players.length + computerPlayers.length > map.maxPlayers) return false
  const ids = new Set([...match.players, ...map.teams].map(p => p.id))
  for (const p of computerPlayers) {
    if (!record(p) || Object.keys(p).length !== 3 ||
        typeof p.id !== 'string' || !/^bot-[a-z0-9-]{1,32}$/.test(p.id) || ids.has(p.id) ||
        typeof p.name !== 'string' || !validName(p.name) ||
        (map.teams.length ? !map.teams.some(team => team.id === p.team) : p.team !== null)) return false
    ids.add(p.id)
  }
  return true
}

export function scoreRoster(match: Match, info: RoundInfo) {
  return info.computerPlayers ? [...match.players, ...info.computerPlayers] : match.players
}

/** Validate against the frozen roster, even if a player left before the final point. */
export function validResult(result: Result, game: Game, map: MapDefinition): boolean {
  const { match, scores, teamScores, winner, stats } = result
  if (!validRoundInfo(result, match, map) || (result.practice && winner !== null)) return false
  const players = scoreRoster(match, result)
  const columns = statColumns(game, map)
  return validScores(scores, players) && validScores(teamScores, map.teams) &&
    (winner === null || players.some(p => p.id === winner) || map.teams.some(t => t.id === winner)) &&
    (stats === undefined || (record(stats) && Object.entries(stats).every(([id, values]) =>
      players.some(p => p.id === id) && validScores(values, columns))))
}

// Binary frames start with the 16 bytes of the match UUID, in display order.
// Only the socket supplies identity. No game-specific fields enter this header.
export function matchHeader(id: string): Uint8Array {
  const hex = id.replaceAll('-', '')
  const header = new Uint8Array(16)
  for (let i = 0; i < header.length; i++) header[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return header
}

export function packet(header: Uint8Array, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(header.length + payload.length)
  bytes.set(header)
  bytes.set(payload, header.length)
  return bytes
}

export function readPacket(header: Uint8Array, bytes: Uint8Array, limit: number): Uint8Array | null {
  if (bytes.length <= header.length || bytes.length > header.length + limit) return null
  for (let i = 0; i < header.length; i++) if (bytes[i] !== header[i]) return null
  return bytes.subarray(header.length)
}
