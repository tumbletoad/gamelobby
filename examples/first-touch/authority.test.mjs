// Plays the built rules without a browser or a lobby. Run npm run build first.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthority } from './dist/authority.mjs'
import { encodePass } from './src/protocol.ts'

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
  game.pass = (id, { miss = 0, turn = game.latest().turn } = {}) =>
    authority.input(id, encodePass(turn, (game.latest().target + miss) % 6), 0)
  game.authority = authority
  game.wait(1)
  return game
}

test('on Club Pitch the first player to reach the goal wins', () => {
  const game = play('pitch', { goal: 2 })
  assert.equal(game.latest().secondsLeft, null)
  const { holder, target: first } = game.latest()
  assert.notEqual(holder, first)
  game.pass('p1')
  assert.notEqual(game.latest().target, first)
  assert.equal(game.latest().holder, first)
  assert.deepEqual(game.latest().pass, { number: 1, player: 'p1', from: holder, to: first, hit: true })
  game.pass('p0')
  assert.equal(game.result, null)
  game.pass('p1')
  assert.deepEqual(game.result, { scores: { p0: 1, p1: 2 }, teamScores: {}, winner: 'p1',
    stats: { p0: { passes: 1, misses: 0 }, p1: { passes: 2, misses: 0 } } })
})

test('on Club Pitch a miss costs half a second and no points', () => {
  const game = play('pitch', { goal: 5 })
  const { holder, target } = game.latest()
  game.pass('p0', { miss: 1 })
  assert.equal(game.latest().pass.hit, false)
  assert.equal(game.latest().holder, holder)
  assert.equal(game.latest().target, target)
  game.wait(14)
  game.pass('p0')
  assert.deepEqual(game.latest().scores, { p0: 0, p1: 0 })
  game.wait(1)
  game.pass('p0')
  assert.deepEqual(game.latest().scores, { p0: 1, p1: 0 })
})

test('a miss stays visible after a rival scores and after reconnecting', () => {
  const game = play('pitch', { goal: 2 })
  game.pass('p0', { miss: 1 })
  game.wait(1)
  game.pass('p1')
  assert.deepEqual(game.latest().wait, { p0: 14 / 30, p1: 0 })
  game.wait(11)
  game.authority.reconnect('p0')
  assert.equal(game.latest().wait.p0, 3 / 30)
  game.pass('p0')
  assert.equal(game.latest().scores.p0, 0)
  game.wait(3)
  game.pass('p0')
  assert.equal(game.latest().wait.p0, 0)
  assert.equal(game.latest().scores.p0, 1)
})

test('on Club Pitch a player alone practises, with no winner', () => {
  const game = play('pitch', { goal: 2 }, [null])
  assert.equal(game.authority.practice, true)
  game.pass('p0')
  assert.equal(game.result, null)
  game.pass('p0')
  assert.equal(game.result.winner, null)
})

test('on Street Court teams score until the time is up, and a miss costs a point', () => {
  const game = play('court', { seconds: 5 }, ['copper', 'sky', 'sky'])
  assert(game.latest().secondsLeft > 4.9)
  game.pass('p0', { miss: 2 })
  game.pass('p1')
  game.pass('p2')
  game.wait(148)
  assert.equal(game.result, null)
  game.wait(1)
  assert.deepEqual(game.result.teamScores, { copper: -1, sky: 2 })
  assert.equal(game.result.winner, 'sky')
})

test('on Street Court equal teams draw', () => {
  const game = play('court', { seconds: 5 }, ['copper', 'sky'])
  game.wait(150)
  assert.equal(game.result.winner, null)
})

test('late, damaged and unknown passes change nothing', () => {
  const game = play('court', { seconds: 5 }, ['copper', 'sky'])
  const { turn, target } = game.latest()
  game.pass('p0')
  const count = game.sent.length
  game.authority.input('p1', encodePass(turn, target), 0)
  const invalid = [[], [1], [1, 6], [0, 0, 0, 1], [0, 0, 0, 1, 6], [0, 0, 0, 1, 255], [0, 0, 0, 1, 0, 0]]
  for (const bytes of invalid) game.authority.input('p1', Uint8Array.from(bytes), 0)
  game.pass('stranger')
  assert.equal(game.sent.length, count)
})

test('on Street Court a delayed pass for turn zero cannot count as turn 256', () => {
  const game = play('court', { seconds: 60 }, ['copper', 'sky'])
  const old = encodePass(0, game.latest().target)
  for (let turn = 0; turn < 256; turn++) {
    game.pass('p0')
    game.wait(6)
  }
  assert.equal(game.latest().turn, 256)
  const before = game.latest()
  game.authority.input('p1', old, 0)
  assert.equal(game.latest(), before)

  // A fresh pass may be a small view into a larger network buffer.
  const pass = encodePass(before.turn, before.target)
  assert.deepEqual([...pass], [0, 0, 1, 0, before.target])
  const packet = new Uint8Array(16 + pass.length)
  packet.set(pass, 16)
  game.authority.input('p1', packet.subarray(16), 0)
  assert.equal(game.latest().turn, 257)
  assert.equal(game.latest().scores.p1, 1)
})

test('a returning player gets the current round, and nobody else is disturbed', () => {
  const game = play('pitch', { goal: 5 })
  game.pass('p1')
  game.authority.reconnect('p1')
  assert.equal(game.latest().to, 'p1')
  assert.deepEqual(game.latest().scores, { p0: 0, p1: 1 })
  game.pass('p1')
  assert.equal(game.latest().scores.p1, 2)
})
