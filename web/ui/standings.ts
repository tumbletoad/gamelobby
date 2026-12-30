import type { Player, Room, Scores } from '../../shared/protocol'

export const SIDES = [
  { team: 'red', label: 'Red' },
  { team: 'blue', label: 'Blue' },
] as const

export type Side = (typeof SIDES)[number]['team']

export const byScore = (players: Player[], scores: Scores): Player[] =>
  [...players].sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0))

export const sideTotal = (players: Player[], scores: Scores, team: Side): number =>
  players.reduce((sum, player) => sum + (player.team === team ? (scores[player.id] ?? 0) : 0), 0)

/** The headline over the results. */
export function verdict({ match, scores }: Room): string {
  if (!match) return 'Round over'
  if (match.mode === 'teams') {
    const red = sideTotal(match.players, scores, 'red')
    const blue = sideTotal(match.players, scores, 'blue')
    return red === blue ? 'Draw' : red > blue ? 'Red wins' : 'Blue wins'
  }
  const [first, second] = byScore(match.players, scores)
  if (!first) return 'Round over'
  return second && (scores[second.id] ?? 0) === (scores[first.id] ?? 0) ? 'Draw' : `${first.name} wins`
}
