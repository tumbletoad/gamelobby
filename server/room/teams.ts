import { randomInt } from 'node:crypto'
import type { Player, Team } from '../../sdk/catalog'

/** Place a new seat after everyone with a saved side has been seated. */
export function smallestSide(teams: Team[], players: Player[]): number {
  const counts = new Map<string, number>()
  for (const { team } of players) if (team !== null) counts.set(team, (counts.get(team) ?? 0) + 1)
  let side = 0
  for (let i = 1; i < teams.length; i++) {
    if ((counts.get(teams[i].id) ?? 0) < (counts.get(teams[side].id) ?? 0)) side = i
  }
  return side
}

function shuffled<T>(items: T[], pick: (limit: number) => number) {
  const order = items.slice()
  for (let i = order.length - 1; i > 0; i--) {
    const j = pick(i + 1)
    const item = order[i]
    order[i] = order[j]
    order[j] = item
  }
  return order
}

/** Deal in rounds so sizes differ by at most one. Randomize which side gets the extra seat. */
export function drawTeams(players: Player[], teams: Team[], pick: (limit: number) => number = randomInt) {
  if (teams.length < 2) return
  const seats = shuffled(players, pick)
  const sides = shuffled(teams, pick)
  if (seats.length > sides.length) {
    // Swapping the team names alone would leave everyone with the same teammates.
    if (seats.every((p, i) => p.team === seats[i % sides.length].team)) {
      const first = seats[0]
      seats[0] = seats[1]
      seats[1] = first
    }
  } else if (seats.every((p, i) => p.team === sides[i].id)) {
    // With at most one player per team, at least change their sides.
    sides.push(sides.shift()!)
  }
  seats.forEach((p, i) => { p.team = sides[i % sides.length].id })
}
