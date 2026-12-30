// Plays the built rules without a browser or a lobby. Run npm run build first.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthority } from './dist/authority.mjs'
import { encodeStrike } from './src/protocol.ts'

function play(mapId, mapSettings, teams = [null, null]) {
  const players = teams.map((team, i) => ({ id: 'p' + i, name: 'Player ' + i, team, settings: { marker: 'arrow' } }))
  const game = { sent: [], result: null }
  const authority = createAuthority({ mapId, mapSettings, players }, {
    send: (bytes, to) => game.sent.push({ to, ...JSON.parse(new TextDecoder().decode(bytes)) }),
    update() {},
    finish: (scores, teamScores, winner, stats) => { game.result ??= { scores, teamScores, winner, stats } }
  })
  let tick = 0
  game.latest = () => game.sent.at(-1)
  game.wait = ticks => { while (ticks-- && !game.result) authority.tick(++tick) }
  game.ring = (id, { miss = 0, turn = game.latest().turn } = {}) =>
    authority.input(id, encodeStrike(turn, (game.latest().glowing + miss) % 6), 0)
  game.authority = authority
  game.wait(1)
  return game
}

test('Courtyard: the first player to reach the goal wins', () => {
  const game = play('courtyard', { goal: 2 })
  assert.equal(game.latest().secondsLeft, null)
  const first = game.latest().glowing
  game.ring('p1')
  assert.notEqual(game.latest().glowing, first)
  game.ring('p0')
  assert.equal(game.result, null)
  game.ring('p1')
  assert.deepEqual(game.result, { scores: { p0: 1, p1: 2 }, teamScores: {}, winner: 'p1',
    stats: { p0: { rings: 1, misses: 0 }, p1: { rings: 2, misses: 0 } } })
})

test('Courtyard: a miss costs half a second and no points', () => {
  const game = play('courtyard', { goal: 5 })
  game.ring('p0', { miss: 1 })
  assert.equal(game.latest().strike.hit, false)
  game.wait(14)
  game.ring('p0')
  assert.deepEqual(game.latest().scores, { p0: 0, p1: 0 })
  game.wait(1)
  game.ring('p0')
  assert.deepEqual(game.latest().scores, { p0: 1, p1: 0 })
})

test('a miss stays visible after a rival rings and after reconnecting', () => {
  const game = play('courtyard', { goal: 2 })
  game.ring('p0', { miss: 1 })
  game.wait(1)
  game.ring('p1')
  assert.deepEqual(game.latest().wait, { p0: 14 / 30, p1: 0 })
  game.wait(11)
  game.authority.reconnect('p0')
  assert.equal(game.latest().wait.p0, 3 / 30)
  game.ring('p0')
  assert.equal(game.latest().scores.p0, 0)
  game.wait(3)
  game.ring('p0')
  assert.equal(game.latest().wait.p0, 0)
  assert.equal(game.latest().scores.p0, 1)
})

test('Courtyard: a player alone practises, with no winner', () => {
  const game = play('courtyard', { goal: 2 }, [null])
  assert.equal(game.authority.practice, true)
  game.ring('p0')
  assert.equal(game.result, null)
  game.ring('p0')
  assert.equal(game.result.winner, null)
})

test('Eclipse: teams score until the time is up, and a miss costs a point', () => {
  const game = play('eclipse', { seconds: 5 }, ['dawn', 'dusk', 'dusk'])
  assert(game.latest().secondsLeft > 4.9)
  game.ring('p0', { miss: 2 })
  game.ring('p1')
  game.ring('p2')
  game.wait(148)
  assert.equal(game.result, null)
  game.wait(1)
  assert.deepEqual(game.result.teamScores, { dawn: -1, dusk: 2 })
  assert.equal(game.result.winner, 'dusk')
})

test('Eclipse: equal teams draw', () => {
  const game = play('eclipse', { seconds: 5 }, ['dawn', 'dusk'])
  game.wait(150)
  assert.equal(game.result.winner, null)
})

test('late, damaged and unknown strikes change nothing', () => {
  const game = play('eclipse', { seconds: 5 }, ['dawn', 'dusk'])
  const { turn, glowing } = game.latest()
  game.ring('p0')
  const count = game.sent.length
  game.authority.input('p1', encodeStrike(turn, glowing), 0)
  const invalid = [[], [1], [1, 6], [0, 0, 0, 1], [0, 0, 0, 1, 6], [0, 0, 0, 1, 255], [0, 0, 0, 1, 0, 0]]
  for (const bytes of invalid) game.authority.input('p1', Uint8Array.from(bytes), 0)
  game.ring('stranger')
  assert.equal(game.sent.length, count)
})

test('Eclipse: a delayed strike for turn zero cannot count as turn 256', () => {
  const game = play('eclipse', { seconds: 60 }, ['dawn', 'dusk'])
  const old = encodeStrike(0, game.latest().glowing)
  for (let turn = 0; turn < 256; turn++) {
    game.ring('p0')
    game.wait(6)
  }
  assert.equal(game.latest().turn, 256)
  const before = game.latest()
  game.authority.input('p1', old, 0)
  assert.equal(game.latest(), before)

  // A fresh strike may be a small view into a larger network buffer.
  const strike = encodeStrike(before.turn, before.glowing)
  assert.deepEqual([...strike], [0, 0, 1, 0, before.glowing])
  const packet = new Uint8Array(16 + strike.length)
  packet.set(strike, 16)
  game.authority.input('p1', packet.subarray(16), 0)
  assert.equal(game.latest().turn, 257)
  assert.equal(game.latest().scores.p1, 1)
})

test('a returning player gets the current round, and nobody else is disturbed', () => {
  const game = play('courtyard', { goal: 5 })
  game.ring('p1')
  game.authority.reconnect('p1')
  assert.equal(game.latest().to, 'p1')
  assert.deepEqual(game.latest().scores, { p0: 0, p1: 1 })
  game.ring('p1')
  assert.equal(game.latest().scores.p1, 2)
})
