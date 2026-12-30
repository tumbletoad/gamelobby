import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TickClock } from '../../server/room/clock.ts'
import { Host } from '../../server/room/host.ts'
import { simulation, type Report } from '../../server/room/simulation.ts'
import type { AuthorityOutput } from '../../sdk/authority.ts'
import type { Match } from '../../sdk/catalog.ts'

test('fixed steps follow absolute deadlines across uneven timer resolutions', () => {
  for (const hz of [30, 60, 120, 144, 240]) {
    const clock = new TickClock(hz, 200)
    let steps = 0
    for (let time = 201; time < 10200; time += 13) steps += clock.due(time)
    steps += clock.due(10200.01)
    assert.equal(steps, hz * 10)
    assert.equal(clock.due(10200.02), 0)
  }
  for (const invalid of [0, -1, 120.5, 241, NaN, Infinity]) assert.throws(() => new TickClock(invalid, 0))
})

test('normal jitter recovers the missed steps and a long sleep discards obsolete time', () => {
  const clock = new TickClock(120, 0)
  assert.equal(clock.due(8), 0)
  assert.equal(clock.due(17), 2)
  assert.equal(clock.due(25.1), 1)
  assert.equal(clock.due(50.1), 3)
  assert.equal(clock.due(100_000), 6)
  assert.equal(clock.due(100_001), 0)
  assert.equal(clock.due(100_009), 1)
})

test('a slow but advancing authority reports real-time progress despite bounded catch-up', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0, tick = 0
  t.mock.method(performance, 'now', () => now)
  const signals: { at: number; tick: number; gap: number }[] = []
  const post = simulation(() => ({ tickRate: 120, tick(n) { tick = n }, input() {} }), {} as Match, report => {
    if (report.type === 'alive') signals.push({ at: now, tick: report.tick, gap: report.longestStepMs })
  })
  post({ type: 'start' })
  for (let i = 0; i < 24; i++) {
    now += 500
    t.mock.timers.tick(500)
  }
  post({ type: 'stop' })
  assert.equal(tick, 144)
  assert.equal(signals.length, 12)
  for (const [i, signal] of signals.entries()) {
    assert.equal(signal.at, 1000 * (i + 1))
    assert.equal(signal.gap, 500)
    assert(signal.tick > (signals[i - 1]?.tick ?? 0))
  }
})

test('a late host check gives queued worker progress a chance to arrive after a machine pause', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  let now = 0, tick = 0
  t.mock.method(performance, 'now', () => now)
  const host = new Host(() => ({ tickRate: 120, tick(n) { tick = n }, input() {} }), [])
  const reports: Report[] = []
  const dispatch = host.open({} as Match, report => reports.push(report))!
  try {
    await Promise.resolve()
    dispatch({ type: 'start' })
    for (const delay of [11_000, 1000, 1000]) {
      now += delay
      t.mock.timers.tick(1000)
      await Promise.resolve()
    }
    assert.equal(tick, 18)
    assert.deepEqual(reports.map(report => report.type), ['online'])
  } finally { dispatch({ type: 'stop' }) }
})

test('a worker reports only the active bytes even if a game reuses an encoding buffer', () => {
  let output: AuthorityOutput
  const reports: Report[] = []
  const post = simulation((_match, sink) => {
    output = sink
    return { tickRate: 60, tick() {}, input() {} }
  }, {} as Match, report => reports.push(report))
  assert.equal(reports.shift()?.type, 'online')
  post({ type: 'start' })
  const backing = new Uint8Array(4096).fill(17)
  output!.send(backing.subarray(100, 105))
  backing.fill(42)
  post({ type: 'stop' })
  assert.equal(reports[0].type, 'data')
  assert.equal(reports[0].payload.buffer.byteLength, 5)
  assert.deepEqual(reports[0].payload, new Uint8Array(5).fill(17))
})

test('a trailing score survives coalescing, a final result bypasses the update limit and stops simulation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let output: AuthorityOutput
  let ticks = 0
  const received: Report[] = []
  const post = simulation((_match, sink) => {
    output = sink
    return { tickRate: 120, tick(n) { ticks = n }, input() {} }
  }, {} as Match, report => received.push(report))
  assert.equal(received.shift()?.type, 'online')
  post({ type: 'start' })
  output!.update({ a: 1 })
  output!.update({ a: 2 })
  const scores = { a: 3 }
  output!.update(scores)
  scores.a = 0
  assert.equal(received.length, 1)
  now = 500
  t.mock.timers.tick(500)
  assert.deepEqual(received[1], { type: 'update', scores: { a: 3 }, teamScores: {} })
  assert(ticks > 0)
  output!.update({ a: 4 })
  output!.finish({ a: 5 })
  const atFinish = ticks
  now += 1000
  t.mock.timers.tick(1000)
  assert.equal(received.length, 3)
  assert.equal(received[2].type, 'finish')
  assert.deepEqual(received[2].scores, { a: 5 })
  assert.equal(ticks, atFinish)
})
