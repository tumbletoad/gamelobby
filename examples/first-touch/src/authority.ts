import type { AuthorityFactory, Scores } from 'gamelobby-sdk/authority'
import { decodePass, encodeSnapshot, missPause, positions, type Snapshot } from './protocol'

const tickRate = 30

/** Pick any of the other five players to receive the next pass. */
function openPlayer(holder: number) {
  return (holder + 1 + Math.floor(Math.random() * (positions - 1))) % positions
}

/** One host simulation per match. Everyone sees the same open player. */
export const createAuthority: AuthorityFactory = (match, output) => {
  const timed = match.mapId === 'court'
  const practice = match.players.length === 1
  const goal = match.mapSettings.goal as number
  const roundTicks = match.mapSettings.seconds as number * tickRate
  const seats = new Map(match.players.map(({ id, team }) =>
    [id, { team, score: 0, passes: 0, misses: 0, waitUntil: 0 }]))

  let now = 0
  let turn = 0
  let holder = Math.floor(Math.random() * positions)
  let target = openPlayer(holder)
  let pass: Snapshot['pass']

  const scores = (): Scores => Object.fromEntries([...seats].map(([id, seat]) => [id, seat.score]))
  function teamScores(): Scores {
    if (!timed) return {}
    const totals: Scores = { copper: 0, sky: 0 }
    for (const { team, score } of seats.values()) totals[team!] += score
    return totals
  }
  const snapshot = () => encodeSnapshot({
    turn, holder, target, pass, scores: scores(), secondsLeft: timed ? (roundTicks - now) / tickRate : null,
    wait: Object.fromEntries([...seats].map(([id, seat]) => [id, Math.max(0, seat.waitUntil - now) / tickRate]))
  })
  function finish(winner: string | null) {
    const stats = Object.fromEntries([...seats].map(([id, { passes, misses }]) => [id, { passes, misses }]))
    output.finish(scores(), teamScores(), winner, stats)
  }

  return {
    tickRate,
    practice,

    tick(tick) {
      now = tick
      // Show the opening and refresh the clock once a second between passes.
      if (tick % tickRate === 1) output.send(snapshot())
      if (timed && tick >= roundTicks) {
        const { copper, sky } = teamScores()
        finish(copper === sky ? null : copper > sky ? 'copper' : 'sky')
      }
    },

    input(id, bytes) {
      const seat = seats.get(id)
      const to = decodePass(bytes, turn)
      if (!seat || !now || to === null || now < seat.waitUntil) return

      const hit = to === target
      pass = { number: (pass?.number ?? 0) + 1, player: id, from: holder, to, hit }
      if (hit) {
        seat.passes++
        seat.score++
        turn++
        holder = to
        target = openPlayer(holder)
      } else {
        seat.misses++
        seat.waitUntil = now + missPause * tickRate
        if (timed) seat.score--
      }
      output.send(snapshot())
      output.update(scores(), teamScores())
      if (!timed && seat.score >= goal) finish(practice ? null : id)
    },

    reconnect(id) {
      output.send(snapshot(), id)
    }
  }
}
