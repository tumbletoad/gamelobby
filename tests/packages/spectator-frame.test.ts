import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import { handshake } from '../../sdk/connect.ts'
import { loadingIdleMs, loadingLimitMs, type Command, type Match } from '../../shared/protocol.ts'
import type { mountGame } from '../../web/frame.ts'

const match: Match = { id: 'round', hostId: 'player', players: [{ id: 'player', name: 'A', team: null, settings: {} }],
  gameId: 'example', mapId: 'solo', gameSettings: {}, mapSettings: {} }

// Exercise the actual frame adapter in Node with no page, game scripts or devices.
// Control the two independent events that can complete preparation in either order.
async function watch(t: TestContext, spectator = true) {
  const bundle = await build({ entryPoints: ['web/frame.ts'], platform: 'browser', bundle: true, write: false,
    format: 'iife', globalName: 'frameAdapter', plugins: [{
      name: 'defer-verification',
      setup(api) {
        api.onResolve({ filter: /^\.\/packages$/ }, () => ({ path: 'stub', namespace: 'test' }))
        api.onLoad({ filter: /^stub$/, namespace: 'test' }, () => ({
          contents: 'export const download = globalThis.download; export class VerificationError extends Error {}'
        }))
      }
    }] })
  const iframe = { contentWindow: {}, sandbox: { add() {} }, style: {}, remove() {}, focus() {} }
  let accept!: (event: unknown) => void
  const outbound: Command[] = [], local: { type: string; spectator?: boolean }[] = []
  const errors: string[] = []
  let verify!: () => void, reject!: () => void
  let chunk!: (bytes: number, total: number) => void
  const download = (_m: Match, _signal: AbortSignal, progress: (fraction: number) => void,
      open: (s: string[], a: object) => void, received: typeof chunk) => {
    chunk = (bytes, total) => {
      received(bytes, total)
      const percent = Math.floor(bytes * 100 / total)
      if (percent && percent < 100) progress(percent / 100)
    }
    open([], {})
    return new Promise((resolve, fail) => {
      verify = () => { progress(1); resolve({ extra: {} }) }
      reject = () => fail(new Error('synthetic'))
    })
  }
  const mount: typeof mountGame = new Script(bundle.outputFiles[0].text + '\nframeAdapter.mountGame').runInNewContext({
    download, AbortController, setTimeout, clearTimeout, performance: { now: () => Date.now() }, Uint8Array, TextEncoder,
    window: { addEventListener(_type: string, handler: typeof accept) { accept = handler }, removeEventListener() {} },
    document: { createElement: () => iframe, getElementById: () => ({}), querySelector: () => null, body: { append() {} } }
  })
  const frame = mount(match, spectator ? 'visitor' : 'player', command => outbound.push(structuredClone(command)), {}, {
    spectator, onInterrupted: reason => errors.push(reason), onLoadFailure: reason => errors.push(reason)
  })
  t.after(() => frame.dispose())
  const port = { onmessage(_event: unknown) {}, postMessage(data: { type: string }) { local.push(data) }, close() {} }
  const hello = (data: string, channel: object) => accept({ data, ports: [channel], source: iframe.contentWindow, origin: 'null' })
  hello('gamelobby:load:2', { postMessage() {}, close() {} })
  hello(handshake, port)
  assert.equal(local[0].spectator, spectator || undefined)
  const send = (data: unknown) => port.onmessage({ data })
  return { outbound, local, errors, send, frame, verify, reject, chunk }
}

test('a seated player coalesces bytes, flushes the last chunk and reserves 100 for verification', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { chunk, verify, outbound, send, errors } = await watch(t, false)
  const progress = { type: 'progress', matchId: match.id }
  chunk(1, 1000)
  t.mock.timers.tick(1999)
  chunk(2, 1000)
  assert.deepEqual(outbound, [])
  t.mock.timers.tick(1)
  assert.deepEqual(outbound.splice(0), [{ ...progress, percent: 0, received: 2 }])
  chunk(3, 1000)
  chunk(11, 1000)
  t.mock.timers.tick(2000)
  assert.deepEqual(outbound.splice(0), [{ ...progress, percent: 1, received: 11 }])
  chunk(999, 1000)
  chunk(1000, 1000)
  send({ type: 'ready' })
  t.mock.timers.tick(2000)
  assert.deepEqual(outbound.splice(0), [{ ...progress, percent: 99, received: 1000 }])
  verify()
  await setImmediate()
  t.mock.timers.tick(loadingLimitMs)
  assert.deepEqual(outbound, [{ ...progress, percent: 100 }, { type: 'ready', matchId: match.id }])
  assert.deepEqual(errors, [])
})

test('a spectator can keep downloading independently and times out on silence', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { chunk, outbound, errors, frame } = await watch(t)
  frame.start()
  for (let minute = 1; minute <= 12; minute++) {
    t.mock.timers.tick(60_000)
    chunk(minute, 100_000)
  }
  t.mock.timers.tick(loadingIdleMs - 1)
  assert.deepEqual(errors, [])
  chunk(12, 100_000)
  t.mock.timers.tick(1)
  assert.deepEqual(errors, ['timeout'])
  assert.deepEqual(outbound, [])
})

test('verification and cancellation suppress queued download reports', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const first = await watch(t, false)
  first.chunk(1, 1000)
  first.frame.dispose()
  const second = await watch(t, false)
  second.chunk(1000, 1000)
  second.verify()
  await setImmediate()
  t.mock.timers.tick(2000)
  assert.deepEqual(first.outbound, [])
  assert.deepEqual(second.outbound, [{ type: 'progress', matchId: match.id, percent: 100 }])
})

test('viewers start once after all three signals, never sending input or delaying other players', async t => {
  for (const order of ['play first', 'files first', 'ready first']) {
    const { frame, verify, send, local, outbound, errors } = await watch(t)
    if (order === 'play first') frame.start()
    send({ type: 'preparing', percent: 90 })
    if (order === 'files first') { verify(); await setImmediate() }
    send({ type: 'ready' })
    assert.deepEqual(outbound, [])
    if (order !== 'files first') { verify(); await setImmediate() }
    frame.start()
    frame.start()
    send({ type: 'ready' })
    send({ type: 'data', payload: Uint8Array.of(1) })
    frame.deliver({ type: 'data', sender: 'server', matchId: 'round', payload: Uint8Array.of(2) })
    assert.deepEqual(local.map(m => m.type), ['init', 'assets', 'start', 'data'])
    assert.deepEqual(outbound, [{ type: 'watching', matchId: 'round', active: true }])
    send({ type: 'failed', reason: 'graphics' })
    assert.deepEqual(errors, ['graphics'])
    assert.deepEqual(outbound[1], { type: 'watching', matchId: 'round', active: false })
  }
})

test('observer download failure is local even after the host has started', async t => {
  const { frame, reject, send, errors, local, outbound } = await watch(t)
  frame.start()
  send({ type: 'ready' })
  reject()
  await setImmediate()
  frame.start()
  assert.deepEqual(errors, ['download'])
  assert.deepEqual(local.map(m => m.type), ['init'])
  assert.deepEqual(outbound, [])
})
