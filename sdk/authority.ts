import type { Match, Scores } from './catalog.ts'
export type * from './catalog.ts'

/** Only a reviewed game on the local host can create a simulation. */
export type AuthorityFactory = (match: Match, output: AuthorityOutput) => Authority

/** An opponent added by the simulation. It has no connection, seat or profile. */
export interface ComputerPlayer {
  /** Match ^bot-[a-z0-9-]{1,32}$ and avoid existing player and team IDs. */
  id: string
  /** Use the same name rules as a party member, up to 24 Unicode code points. */
  name: string
  /** A declared team on team maps, null on individual maps. */
  team: string | null
}

export interface AuthorityOutput {
  /** Omit playerId to broadcast to all players. */
  send(payload: Uint8Array, playerId?: string): void
  /** Check before encoding a public snapshot. True only while spectators are watching a running match. */
  readonly spectators?: boolean
  /** Send one public snapshot to all spectators. Up to 16 KiB each, 20 per second sustained with a two-snapshot burst. */
  sendSpectators?(payload: Uint8Array): void
  update(scores: Scores, teamScores?: Scores): void
  /** Group stats by player, then by stat IDs from the game and the active map. */
  finish(scores: Scores, teamScores?: Scores, winner?: string | null, stats?: Record<string, Scores>): void
}

export interface Authority {
  tickRate: number
  /** Declare once at creation. Humans and computers together must fit the map's maxPlayers. */
  computerPlayers?: ComputerPlayer[]
  /** Training rounds report scores, but finish with no winner and do not count as draws. */
  practice?: boolean
  /** One-based simulation time, independent of browser focus and rendering. */
  tick(tick: number): void
  /** The transport authenticates playerId. Treat the entire payload as untrusted. */
  input(playerId: string, payload: Uint8Array, rttMs: number): void
  disconnect?(playerId: string): void
  reconnect?(playerId: string): void
  dispose?(): void
}
