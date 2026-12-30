import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AuthorityFactory } from '../../sdk/authority.ts'
import type { Match } from '../../sdk/catalog.ts'
import { Link } from './impairment.ts'
import { replay, type ClientFactory } from './replay.ts'

const match: Match = {
  id: 'round', gameId: 'fixture', mapId: 'example', hostId: 'first', gameSettings: {}, mapSettings: {},
  players: ['first', 'second'].map(id => ({ id, name: id, team: null, settings: {} }))
}

const factory: AuthorityFactory = (match, out) => {
  const values = new Map<string, number>()
  return {
    tickRate: 120,
    input(id, data) { values.set(id, data[0]) },
    tick(tick) {
      if (tick % 2 === 0) {
        for (const p of match.players) out.send(Uint8Array.of(values.get(p.id) ?? 0), p.id)
      }
      if (tick === 1200) out.finish(Object.fromEntries(values))
    }
  }
}

const scripted: ClientFactory<number> = (m, id, send) => {
  let latest = 0
  return {
    receive(data) { latest = data[0] },
    frame() {
      send(Uint8Array.of(m.hostId === id ? 1 : 2))
      return latest || null
    },
    dispose() {}
  }
}

test('replays are repeatable and report exact per-player byte, loss, reordering and duplication counts', () => {
  function run(seed: number) {
    return replay({
      createAuthority: factory, createHeadlessClient: scripted, match, seed, seconds: 15,
      conditions: [
        { rttMs: 0, fps: 144 },
        { rttMs: 140, uplinkMs: 85, jitterMs: 60, loss: 0.1, duplicate: 0.05, fps: 30,
          stalls: [{ startMs: 3500, durationMs: 400, mode: 'drop' }] }
      ],
      onFrame(id, value) { assert.equal(value, id === 'first' ? 1 : 2) }
    })
  }
  const first = run(18)
  assert.deepEqual(run(18), first)
  assert.notDeepEqual(run(19), first)
  assert.equal(first.tick, 1200)
  assert.equal(first.elapsedMs, 10_000)
  assert.deepEqual(first.result?.scores, { first: 1, second: 2 })
  const [fast, slow] = first.players
  assert.equal(fast.frames, 1440)
  assert.equal(fast.snapshots.payloadBytes, 600)
  assert.equal(fast.snapshots.dropped, 0)
  assert.equal(slow.frames, 300)
  for (const link of [slow.inputs, slow.snapshots]) {
    assert(link.dropped > 0 && link.duplicated > 0 && link.stale > link.duplicated)
    assert.equal(link.delivered + link.pending, link.sent + link.duplicated - link.dropped)
    assert(link.gapMs.max > 300)
  }
})

test('an ordered stall holds old data and releases it in order without mutating bytes', () => {
  const link = new Link(1, {
    rttMs: 80, ordered: true, stalls: [{ startMs: 20, durationMs: 200, mode: 'hold' }]
  }, false)
  const data = Uint8Array.of(0)
  for (let i = 0; i < 30; i++) {
    data[0] = i
    link.send(data, i * 10)
  }
  const got: number[] = []
  link.deliver(259, p => got.push(p[0]))
  assert.deepEqual(got, [0, 1])
  link.deliver(330, p => got.push(p[0]))
  assert.deepEqual(got, Array.from({ length: 30 }, (_, i) => i))
  assert.equal(link.report().delayMs.max, 240)
  assert.equal(link.report().gapMs.max, 210)
  assert.equal(link.report().stale, 0)
})

test('a guest can lose control while still seeing the game and vice versa', () => {
  const { players: [, guest] } = replay({
    createAuthority: factory, createHeadlessClient: scripted, match, seed: 53, seconds: 5,
    conditions: [{ rttMs: 4 }, { rttMs: 60, ordered: true, fps: 60, stalls: [
      { startMs: 500, durationMs: 1200, mode: 'hold', direction: 'uplink' },
      { startMs: 3000, durationMs: 300, mode: 'drop', direction: 'downlink' }
    ] }]
  })
  assert(guest.inputs.gapMs.max! >= 1200)
  assert.equal(guest.inputs.dropped, 0)
  assert(guest.snapshots.gapMs.max! >= 300 && guest.snapshots.gapMs.max! < 350)
  assert.equal(guest.snapshots.dropped, 18)
})

test('a permanently stalled guest cannot stop the independent clock or the other player', () => {
  const report = replay({
    createAuthority: factory, createHeadlessClient: scripted, match, seed: 1, seconds: 4,
    conditions: [{ rttMs: 10, loss: 1 }, { rttMs: 50, ordered: true }]
  })
  assert.equal(report.tick, 480)
  assert.equal(report.result, null)
  assert.equal(report.players[0].rendered, 0)
  assert(report.players[1].rendered > 230)
})

test('a replay snapshots the initial authority roster and practice flag through finish', () => {
  const bot = { id: 'bot-2', name: 'Sage', team: null }
  const report = replay({
    createAuthority(_, output) {
      const computerPlayers = [{ ...bot }]
      return {
        tickRate: 60, computerPlayers, practice: false,
        input() {},
        tick() {
          computerPlayers[0].name = 'Renamed'
          output.finish({ [bot.id]: 1 }, {}, bot.id)
        }
      }
    },
    createHeadlessClient: scripted, match, seed: 414, seconds: 1,
    conditions: [{ rttMs: 10 }, { rttMs: 20 }]
  })
  assert.deepEqual(report.computerPlayers, [bot])
  assert.deepEqual(report.result?.computerPlayers, [bot])
  assert.equal(report.result?.practice, false)
  assert.equal(report.result.winner, bot.id)
})
