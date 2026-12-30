import type { Match, Scores } from './catalog'

/** Only a reviewed game on the local host can create a simulation. */
export type AuthorityFactory = (match: Match, output: AuthorityOutput) => Authority

/** An opponent added by the simulation. It has no connection, seat or profile. */
export interface ComputerPlayer {
  /** Unique within the round, e.g. "bot-3". */
  id: string
  name: string
  team: string | null
}

export interface AuthorityOutput {
  /** Omit playerId to broadcast. */
  send(payload: Uint8Array, playerId?: string): void
  update(scores: Scores, teamScores?: Scores): void
  /** Stats are grouped by player, then by the stat IDs declared in game.json. */
  finish(scores: Scores, teamScores?: Scores, winner?: string | null, stats?: Record<string, Scores>): void
}

export interface Authority {
  tickRate: number
  /** Declare once when creating the round. Scores and statistics may include these IDs. */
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
