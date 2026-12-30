import type { Match, Mode, Player, Scores } from '../sdk/index'
export type { Match, Mode, Player, Scores }
export interface Room {
  code: string
  hostId: string
  players: Player[]
  mode: Mode
  phase: 'lobby' | 'loading' | 'playing' | 'results'
  match: Match | null
  ready: string[]
  scores: Scores
  startedAt: number | null
  note: string
}
export type Command =
  | { type: 'create'; name: string }
  | { type: 'join'; name: string; code: string }
  | { type: 'mode'; mode: Mode }
  | { type: 'team'; team: 'red' | 'blue' }
  | { type: 'launch' }
  | { type: 'return' }
  | { type: 'ready'; matchId: string }
  | { type: 'data'; matchId: string; payload: unknown }
  | { type: 'update' | 'finish'; matchId: string; scores: Scores }
export type Event =
  | { type: 'state'; selfId: string; room: Room }
  | { type: 'error'; message: string }
  | { type: 'data'; matchId: string; sender: string; payload: unknown }
