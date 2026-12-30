import type { AuthorityFactory, Scores } from 'gamelobby-sdk/authority'
import { bellCount, decodeStrike, encodeSnapshot, missPause, type Snapshot } from './protocol'

const tickRate = 30

/** Runs once per match, on the host's computer. Only this file decides who scores. */
export const createAuthority: AuthorityFactory = (match, output) => {
  const eclipse = match.mapId === 'eclipse'
  const practice = match.players.length === 1
  // The lobby has already checked these against game.json.
  const goal = match.mapSettings.goal as number
  const roundTicks = match.mapSettings.seconds as number * tickRate

  const seats = new Map(match.players.map(({ id, team }) =>
    [id, { team, score: 0, rings: 0, misses: 0, waitUntil: 0 }]))
  let now = 0
  let turn = 0
  let glowing = Math.floor(Math.random() * bellCount)
  let strike: Snapshot['strike']

  const scores = (): Scores => Object.fromEntries([...seats].map(([id, seat]) => [id, seat.score]))
  function teamScores(): Scores {
    if (!eclipse) return {}
    const totals: Scores = { dawn: 0, dusk: 0 }
    for (const { team, score } of seats.values()) totals[team!] += score
    return totals
  }
  const snapshot = () => encodeSnapshot({
    turn, glowing, strike, scores: scores(), secondsLeft: eclipse ? (roundTicks - now) / tickRate : null,
    wait: Object.fromEntries([...seats].map(([id, seat]) => [id, Math.max(0, seat.waitUntil - now) / tickRate]))
  })
  function finish(winner: string | null) {
    const stats = Object.fromEntries([...seats].map(([id, { rings, misses }]) => [id, { rings, misses }]))
    output.finish(scores(), teamScores(), winner, stats)
  }

  return {
    tickRate,
    practice,

    tick(tick) {
      now = tick
      // Strikes send their own snapshot. This one starts the round and covers any that got lost.
      if (tick % tickRate === 1) output.send(snapshot())
      if (eclipse && tick >= roundTicks) {
        const { dawn, dusk } = teamScores()
        finish(dawn === dusk ? null : dawn > dusk ? 'dawn' : 'dusk')
      }
    },

    input(id, bytes) {
      const seat = seats.get(id)
      const bell = decodeStrike(bytes, turn)
      // A strike for an earlier turn lost the race. Ignore it, since the player aimed well.
      if (!seat || !now || bell === null || now < seat.waitUntil) return

      const hit = bell === glowing
      if (hit) {
        seat.rings++
        seat.score++
        turn++
        // Any bell except the one that just rang.
        glowing = (glowing + 1 + Math.floor(Math.random() * (bellCount - 1))) % bellCount
      } else {
        seat.misses++
        seat.waitUntil = now + missPause * tickRate
        if (eclipse) seat.score--
      }
      strike = { number: (strike?.number ?? 0) + 1, player: id, bell, hit }
      output.send(snapshot())
      output.update(scores(), teamScores())
      if (!eclipse && seat.score >= goal) finish(practice ? null : id)
    },

    // The lobby holds a lost seat for a few seconds and the score stays here.
    // Show the returning player the current round at once.
    reconnect(id) {
      output.send(snapshot(), id)
    }
  }
}
