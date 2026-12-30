import type { Catalog, Game, MapDefinition, Match, Player, Scores, Selection, Settings, Value } from '../sdk/catalog'
export type { Match, Player, Scores, Selection, Settings, Value }

export interface Result {
  match: Match
  scores: Scores
  teamScores: Scores
  /** A player or team id. A draw has no winner. */
  winner: string | null
  stats?: Record<string, Scores>
}

export interface Room extends Selection {
  code: string
  hostId: string
  players: Player[]
  phase: 'lobby' | 'loading' | 'playing'
  match: Match | null
  ready: string[]
  disconnected: string[]
  ping: Record<string, number | null>
  scores: Scores
  teamScores: Scores
  startedAt: number | null
  result: Result | null
  note: string
}

export type Command =
  | { type: 'create'; name: string; gameId?: string; mapId?: string; settings?: Settings }
  | { type: 'join'; name: string; code: string; settings?: Settings }
  | { type: 'select'; gameId: string; mapId: string }
  | { type: 'setting'; scope: 'game' | 'map' | 'player'; id: string; value: Value }
  | { type: 'rename'; name: string }
  | { type: 'remove'; playerId: string }
  | { type: 'team'; team: string }
  | { type: 'launch' }
  | { type: 'return' }
  | { type: 'leave' }
  | { type: 'progress'; matchId: string; percent: number }
  | { type: 'ready'; matchId: string }
  | { type: 'failed'; matchId: string }
  | { type: 'data'; matchId: string; payload: Uint8Array }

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
export type Control = Exclude<Command, { type: 'data' }> | { type: 'resume'; token: string }
export type Notice = Exclude<Event, DataEvent> | { type: 'session'; token: string } | { type: 'pulse' }

export const inputLimit = 16 * 1024
export const snapshotLimit = 64 * 1024
export const controlLimit = 16 * 1024
export const stateLimit = 256 * 1024
export const reconnectWindow = 15_000
export const loadingIdleMs = 120_000
export const loadingLimitMs = 600_000
export const revisionChanged = 'The host has updated. Reload GameLobby to join.'
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validName(name: string): boolean {
  return name === name.trim() && /[^\s\p{Cf}]/u.test(name) && [...name].length <= 24 &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
}

export function partyLimit(catalog: Catalog): number {
  return Math.max(0, ...catalog.games.flatMap(g => g.maps.map(m => m.maxPlayers)))
}

export function launchBlocker({ players, disconnected }: Room, map: MapDefinition): string {
  const missing = map.minPlayers - players.length
  if (missing > 0) return `Needs ${missing} more ${missing === 1 ? 'player' : 'players'}.`
  if (players.length > map.maxPlayers) return `${map.name} holds up to ${map.maxPlayers} players.`
  const away = players.find(player => disconnected.includes(player.id))
  if (away) return `Waiting for ${away.name} to reconnect.`
  // A map that starts with fewer players than teams fills the empty side itself.
  if (map.minPlayers >= map.teams.length && map.teams.some(team => !players.some(p => p.team === team.id))) {
    return 'Each team needs a player.'
  }
  return ''
}

export function validScores(values: unknown, keys: { id: string }[]): values is Scores {
  return record(values) && Object.entries(values).every(([key, n]) =>
    keys.some(k => k.id === key) && Number.isFinite(n))
}

/** Validate against the frozen roster, even if a player left before the final point. */
export function validResult(result: Result, game: Game, map: MapDefinition): boolean {
  const { match: { players }, scores, teamScores, winner, stats } = result
  return validScores(scores, players) && validScores(teamScores, map.teams) &&
    (winner === null || players.some(p => p.id === winner) || map.teams.some(t => t.id === winner)) &&
    (stats === undefined || (record(stats) && Object.entries(stats).every(([id, values]) =>
      players.some(p => p.id === id) && validScores(values, game.stats ?? []))))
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
