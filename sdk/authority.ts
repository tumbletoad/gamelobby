import type { Match, Scores } from './catalog'

/** Only a reviewed game on the local host can create a simulation. */
export type AuthorityFactory = (match: Match, output: AuthorityOutput) => Authority

export interface AuthorityOutput {
  /** Omit playerId to broadcast. */
  send(payload: Uint8Array, playerId?: string): void
  update(scores: Scores, teamScores?: Scores): void
  /** Stats are grouped by player, then by the stat IDs declared in game.json. */
  finish(scores: Scores, teamScores?: Scores, winner?: string | null, stats?: Record<string, Scores>): void
}

export interface Authority {
  tickRate: number
  /** One-based simulation time, independent of browser focus and rendering. */
  tick(tick: number): void
  /** The transport authenticates playerId. Treat the entire payload as untrusted. */
  input(playerId: string, payload: Uint8Array, rttMs: number): void
  disconnect?(playerId: string): void
  reconnect?(playerId: string): void
  dispose?(): void
}
