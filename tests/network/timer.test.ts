import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { startClock, type WakeSource } from '../../server/room/clock.ts'
import { simulation } from '../../server/room/simulation.ts'
import { desktopWake, supervise, timerSetup } from '../../server/room/timer.ts'
import type { Match } from '../../shared/protocol.ts'

const receipt = { size: 111616, digest: 'c'.repeat(64) }
const setup = { type: 'timer-setup', localKey: 's'.repeat(43), ...receipt }

test('private timer setup accepts exactly a marker and a bounded build receipt', () => {
  const message = { ...setup }
  const accepted = timerSetup(message)
  message.digest = 'b'.repeat(64)
  assert.deepEqual(accepted, { localKey: setup.localKey, receipt })
  for (const extra of [
    { type: 'internet-setup' }, { localKey: null }, { localKey: 'z'.repeat(42) }, { localKey: '/'.repeat(43) },
    { size: '100' }, { size: 0 }, { size: -4 }, { size: 1.5 }, { size: 1000001 }, { size: NaN }, { size: Infinity },
    { digest: 'A'.repeat(64) }, { digest: 'g'.repeat(64) }, { digest: 'a'.repeat(63) }, { digest: [receipt.digest] },
    { path: 'anything' }, { args: [] }, { origin: 'https://example.invalid' }
  ]) assert.equal(timerSetup({ ...setup, ...extra }), undefined)
  const ordinary = desktopWake(receipt, new AbortController().signal)
  assert.equal(ordinary(assert.fail, assert.fail), undefined)
})

function unexpected(error: unknown): never { throw error }

function time(t: TestContext) {
  let now = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  return (ms: number, stalled = false) => {
    now += ms
    if (!stalled) t.mock.timers.tick(ms)
  }
}

function pipe() {
  let kills = 0, pulses = 0, fallback = 0
  const local = new AbortController()
  const child = Object.assign(new EventEmitter(), {
    pid: 1, signalCode: null, exitCode: null as number | null,
    stdin: new PassThrough(), stdout: new PassThrough(),
    kill() { kills++; return true }
  })
  const source: WakeSource = (wake, ordinary) => supervise(child, local.signal,
    () => { pulses++; wake() }, () => { fallback++; ordinary() })
  const send = (size = 1, byte = 1) => child.stdout.emit('data', Buffer.alloc(size, byte))
  const counts = () => ({ pulses, fallback, kills })
  return { child, local, source, send, counts }
}

test('the first wake centres deadlines without advancing the simulation early', t => {
  const advance = time(t)
  for (let offset = 1; offset <= 17; offset++) {
    const { source, send } = pipe()
    let last = 0
    const stop = startClock(120, tick => { assert.equal(tick, last + 1); last = tick }, unexpected, source)
    advance(offset)
    send()
    const first = last
    for (let i = 1; i <= 240; i++) {
      advance(i % 3 === 0 ? 9 : 8)
      send()
      assert(last <= Math.floor((offset + Math.floor(i * 25 / 3)) * .12))
      if (i > 1) assert(last === first + i || last === first + i - 1)
    }
    assert(last - first >= 239)
    stop()
  }
})

test('only an active 120 Hz match subscribes, and a finish during a batch releases exactly once', t => {
  const advance = time(t)
  for (const tickRate of [30, 60, 120, 144, 240]) {
    const { source, counts, send } = pipe()
    let opened = 0, last = 0
    const dispatch = simulation((_match, out) => ({
      tickRate, input() {}, tick(n) { last = n; if (n === 1) out.finish({}) }
    }), {} as Match, report => assert.notEqual(report.type, 'failed'), undefined, (pulse, fallback) => {
      opened++
      return source(pulse, fallback)
    })
    assert.equal(opened, 0)
    dispatch({ type: 'start' })
    dispatch({ type: 'disconnect', id: 'temporary' })
    dispatch({ type: 'reconnect', id: 'temporary' })
    assert.equal(opened, Number(tickRate === 120))
    assert.equal(counts().kills, 0)
    send()
    advance(18)
    send(2)
    advance(60)
    assert.equal(last, 1)
    assert.equal(counts().kills, opened)
    dispatch({ type: 'stop' })
    assert.equal(counts().kills, opened)
  }
})

test('ordinary steps continue through startup, a failed launch and loss of captaincy', t => {
  const advance = time(t)
  for (const mode of ['throw', 'absent', 'slow', 'handoff']) {
    const { source, send, local, counts } = pipe()
    let tick = 0
    const stop = startClock(120, n => { tick = n }, unexpected, (pulse, fallback) => {
      if (mode === 'throw') throw Error('unavailable')
      if (mode !== 'absent') return source(pulse, fallback)
    })
    for (let i = 0; i < 50; i++) {
      advance(10)
      if (mode === 'handoff' && i === 15) local.abort()
    }
    advance(1)
    assert.equal(tick, 60)
    send()
    for (let i = 0; i < 10; i++) advance(10)
    assert.equal(tick, 72)
    assert.equal(counts().pulses, 0)
    assert.equal(counts().kills, Number(mode === 'slow' || mode === 'handoff'))
    stop()
  }
})

test('a packet queue after suspension is one check, followed by six steady wakes before recovery', t => {
  const advance = time(t)
  const { source, counts, send, local } = pipe()
  let tick = 0
  const stop = startClock(120, n => { tick = n }, unexpected, source)
  send()
  advance(420, true)
  send(50)
  assert.equal(tick, 6)
  assert.deepEqual(counts(), { pulses: 1, fallback: 1, kills: 0 })
  for (let i = 0; i < 5; i++) { advance(8); send() }
  assert(tick > 6)
  assert.equal(counts().pulses, 1)
  advance(8)
  send()
  assert.equal(counts().pulses, 2)
  // The long sleep reset the deadlines. Centre them again on recovery,
  // so a little jitter around the new phase cannot alternate two and zero steps.
  for (let i = 0; i < 10; i++) for (const gap of [11, 6, 8]) {
    const before: number = tick
    advance(gap)
    send()
    assert.equal(tick, before + 1)
  }
  const recovered = counts().pulses
  assert.equal(recovered, 32)
  local.abort()
  const atHandoff = tick
  for (let i = 0; i < 12; i++) { advance(8); send() }
  assert(tick > atHandoff)
  assert.deepEqual(counts(), { pulses: recovered, fallback: 2, kills: 1 })
  stop()
})

test('repeated 30 ms pauses preserve the ordinary step count and the original wake phase', t => {
  const advance = time(t)
  for (const interval of [300, 1000]) for (const blocked of [true, false]) {
    const { source, counts, send } = pipe()
    let ordinary = 0, actual = 0, seen = 0
    const plain = startClock(120, n => { ordinary = n }, unexpected)
    const stop = startClock(120, n => { actual = n }, unexpected, source)
    // Both clocks see the same monotonic time. Pause either the entire worker
    // or just its helper, then deliver any buffered signals as a single block.
    for (let ms = 0; ms < 30000;) {
      const step = blocked && ms % interval === 150 ? 30 : 1
      ms += step
      advance(step)
      if (ms % interval > 150 && ms % interval < 180) continue
      const total = Math.floor(ms * .12)
      if (total > seen) send(total - seen)
      seen = total
    }
    assert.equal(counts().kills, 0)
    assert.equal(counts().fallback, 30000 / interval)
    assert(ordinary >= 3599)
    assert(Math.abs(ordinary - actual) <= 1, 'recovery cost more than one step across the whole run')
    stop()
    plain()
  }
})

test('a failed spawn with missing pipes can report its error after startup without ending a match', t => {
  const advance = time(t)
  for (const stdin of [undefined, new PassThrough()]) {
    const child = Object.assign(new EventEmitter(), { stdin, stdout: null, pid: undefined, exitCode: null,
      signalCode: null, kill: () => assert.fail('no process was started') })
    const local = new AbortController()
    let tick = 0
    const stop = startClock(120, n => { tick = n }, unexpected, (pulse, fallback) =>
      supervise(child, local.signal, pulse, fallback))
    child.emit('error', Error('no available pipes'))
    assert(!stdin || stdin.destroyed)
    advance(600)
    assert.equal(tick, 6)
    local.abort()
    stop()
  }
})

test('invalid output, loss of a pipe, error, exit and silence permanently retire the signal', t => {
  const advance = time(t)
  for (const mode of ['empty', 'wrong', 'flood', 'stdin', 'stdout', 'close', 'end', 'error', 'exit', 'silent', 'suspend']) {
    const { source, counts, child, send } = pipe()
    let tick = 0
    const stop = startClock(120, n => { tick = n }, unexpected, source)
    send()
    if (mode === 'empty') send(0)
    else if (mode === 'wrong') send(1, 2)
    else if (mode === 'flood') send(32)
    else if (mode === 'stdin' || mode === 'stdout') child[mode].emit('error', Error('pipe'))
    else if (mode === 'close' || mode === 'end') child.stdout.emit(mode)
    else if (mode === 'error') child.emit('error', Error('spawn'))
    else if (mode === 'exit') { child.exitCode = 1; child.emit('exit', 1) }
    else if (mode === 'silent') { advance(26); advance(1200) }
    else { advance(1500, true); send() }
    const before = tick
    send()
    advance(100)
    assert(tick > before, mode)
    assert(child.stdin.destroyed && child.stdout.destroyed, mode)
    assert.equal(counts().pulses, 1)
    assert.equal(counts().kills, Number(mode !== 'exit'))
    stop()
  }
})

test('several short stalls cannot cause unbounded switching', t => {
  const advance = time(t)
  const { source, counts, send } = pipe()
  const stop = startClock(120, () => {}, unexpected, source)
  send()
  for (let i = 1; i <= 5; i++) {
    advance(30)
    for (let j = 0; j < 8; j++) { advance(8); send() }
    assert.equal(counts().kills, Number(i === 5))
  }
  stop()
})

test('a failed tick stops both clocks even if more notifications are queued', t => {
  const advance = time(t)
  const { source, counts, send } = pipe()
  const fault = Error('fault')
  let attempts = 0
  const errors: unknown[] = []
  const stop = startClock(120, () => { attempts++; throw fault }, error => errors.push(error), source)
  send()
  advance(17)
  send(2)
  advance(50)
  send()
  stop()
  assert.equal(attempts, 1)
  assert.deepEqual(errors, [fault])
  assert.equal(counts().kills, 1)
})
