export type Mode = 'ffa' | 'teams'
export interface Player { id: string; name: string; team: 'red' | 'blue' | null }
export interface Match { id: string; hostId: string; mode: Mode; players: Player[] }
export interface Scores { [playerId: string]: number }
export interface GameSession {
  selfId: string
  match: Match
  ready(): void
  onStart(callback: () => void): void
  send(payload: unknown): void
  onMessage(callback: (sender: string, payload: unknown) => void): void
  onLeave(callback: (id: string) => void): void
  update(scores: Scores): void
  finish(scores: Scores): void
}
export { connect } from './connect'
