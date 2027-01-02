import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { AuthorityOutput, Match } from '../../sdk/authority.ts'
import { Host } from '../../server/room/host.ts'
import { PortBudget } from '../../server/room/port.ts'
import { simulation, type Report } from '../../server/room/simulation.ts'
import { bundleHost } from './bundle.ts'

const match = { gameId: 'example', players: [{ id: 'one' }] } as Match

test('only an active, running match produces public snapshots, without player callbacks', () => {
  for (const ending of ['finish', 'stop', 'failure']) {
    let output!: AuthorityOutput
    let disposed = 0
    const reports: Report[] = []
    const post = simulation((_, out) => {
      output = out
      return {
        tickRate: 60, tick() {}, input() { throw Error('test failure') },
        disconnect: assert.fail, reconnect: assert.fail,
        dispose() {
          disposed++
          assert.equal(out.spectators, false)
          out.sendSpectators!(Uint8Array.of(9))
        }
      }
    }, match, report => reports.push(report))
    try {
      post({ type: 'spectators', active: true })
      assert.equal(output.spectators, false)
      output.sendSpectators!(Uint8Array.of(1))
      post({ type: 'start' })
      assert.equal(output.spectators, true)
      post({ type: 'spectators', active: false })
      assert.equal(output.spectators, false)
      output.sendSpectators!(Uint8Array.of(2))
      post({ type: 'spectators', active: true })
      output.sendSpectators!(Uint8Array.of(3))
      if (ending === 'finish') output.finish({})
      else if (ending === 'stop') post({ type: 'stop' })
      else post({ type: 'input', id: 'one', payload: Uint8Array.of(1), rttMs: 0 })
      post({ type: 'spectators', active: true })
      post({ type: 'start' })
      assert.equal(output.spectators, false)
      output.sendSpectators!(Uint8Array.of(4))
    } finally { post({ type: 'stop' }) }
    assert.equal(disposed, 1)
    assert.deepEqual(reports[1], { type: 'spectators', payload: Uint8Array.of(3) })
    const terminal = ending === 'stop' ? [] : [ending === 'finish' ? 'finish' : 'failed']
    assert.deepEqual(reports.map(r => r.type), ['online', 'spectators', ...terminal])
  }
})

test('spectators share one 20 Hz allowance across toggles and receive only the copied view', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let output!: AuthorityOutput
  const reports: Report[] = []
  const post = simulation((_, out) => {
    output = out
    return { tickRate: 60, tick() {}, input() {} }
  }, match, report => reports.push(report))
  t.after(() => post({ type: 'stop' }))
  post({ type: 'start' })
  assert.equal(output.spectators, false)
  post({ type: 'spectators', active: true })
  const send = output.sendSpectators!
  const backing = Buffer.alloc(64 * 1024)
  send([] as unknown as Uint8Array)
  send(new Uint8Array())
  send(backing.subarray(0, 16 * 1024 + 1))
  send(backing.subarray(23, 23 + 16 * 1024).fill(17))
  backing.fill(42)
  assert.equal(reports[1].type, 'spectators')
  assert.equal(reports[1].payload.buffer.byteLength, 16 * 1024)
  assert.deepEqual(reports[1].payload, new Uint8Array(16 * 1024).fill(17))
  const bytes = Uint8Array.of(1)
  send(bytes)
  post({ type: 'spectators', active: false })
  post({ type: 'spectators', active: true })
  send(bytes)
  output.send(bytes)
  output.send(bytes, 'one')
  assert.deepEqual(reports.map(r => r.type), ['online', 'spectators', 'spectators', 'data', 'data'])
  for (now = 10; now <= 1000; now += 10) send(bytes)
  assert.equal(reports.filter(r => r.type === 'spectators').length, 22)
})

test('a full spectator queue cannot borrow a broadcast or player slot', () => {
  const host = new PortBudget(match.players)
  const worker = new PortBudget(match.players, structuredClone(host.pending))
  assert(!worker.claim('spectators', 'one'))
  assert(worker.claim('spectators'))
  assert(worker.claim('spectators'))
  assert(!worker.claim('spectators'))
  for (let i = 0; i < 8; i++) {
    assert(worker.claim('snapshot'))
    assert(worker.claim('snapshot', 'one'))
  }
  host.received('spectators')
  assert(worker.claim('spectators'))
  assert(!worker.claim('spectators'))
  assert(!worker.claim('snapshot'))
  assert(!worker.claim('snapshot', 'one'))
})

test('the host drops spectator reports still in flight after deactivation', async t => {
  let output!: AuthorityOutput
  const host = new Host((_, out) => {
    output = out
    return { tickRate: 60, tick() {}, input() {} }
  }, [])
  const reports: Report[] = []
  const post = host.open(match, report => reports.push(report))!
  t.after(() => post({ type: 'stop' }))
  post({ type: 'start' })
  post({ type: 'spectators', active: true })
  output.sendSpectators!(Uint8Array.of(1))
  post({ type: 'spectators', active: false })
  output.send(Uint8Array.of(2))
  await Promise.resolve()
  assert.deepEqual(reports.map(r => r.type), ['online', 'data'])
})

test('the bundled worker and host release spectator capacity after delivery', { timeout: 5000 }, async t => {
  const { authority, cleanup } = await bundleHost()
  const url = new URL('host.mjs', authority)
  t.after(cleanup)
  await build({ entryPoints: ['server/room/host.ts'], bundle: true, platform: 'node',
    target: 'node22', format: 'esm', outfile: fileURLToPath(url) })
  const { Host: BundledHost }: typeof import('../../server/room/host.ts') = await import(url.href)
  const host = new BundledHost(authority, [{ id: match.gameId }])
  const reports: Report[] = []
  await new Promise<void>((resolve, reject) => {
    const post = host.open(match, report => {
      if (report.type === 'failed') reject(Error(report.operation))
      if (report.type !== 'spectators') return
      reports.push(report)
      if (reports.length === 4) resolve()
    })!
    t.after(() => post({ type: 'stop' }))
    post({ type: 'start' })
    post({ type: 'spectators', active: true })
  })
  for (const report of reports) assert.deepEqual(report, { type: 'spectators', payload: Uint8Array.of(42) })
})
