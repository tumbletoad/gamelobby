import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import { handshake } from '../../sdk/connect.ts'
import type { Command, Match } from '../../shared/protocol.ts'
import type { mountGame } from '../../web/frame.ts'

const match: Match = { id: 'round', hostId: 'player', players: [{ id: 'player', name: 'A', team: null, settings: {} }],
  gameId: 'example', mapId: 'solo', gameSettings: {}, mapSettings: {} }

// Exercise the actual frame adapter in Node with no page, game scripts or devices.
// Control the two independent events that can complete preparation in either order.
async function watch(t: TestContext) {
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
  const download = (_m: Match, _signal: AbortSignal, progress: (fraction: number) => void, open: (s: string[], a: object) => void) => {
    progress(1)
    open([], {})
    return new Promise((resolve, fail) => {
      verify = () => resolve({ extra: {} })
      reject = () => fail(new Error('synthetic'))
    })
  }
  const mount: typeof mountGame = new Script(bundle.outputFiles[0].text + '\nframeAdapter.mountGame').runInNewContext({
    download, AbortController, setTimeout, clearTimeout, performance, Uint8Array, TextEncoder,
    window: { addEventListener(_type: string, handler: typeof accept) { accept = handler }, removeEventListener() {} },
    document: { createElement: () => iframe, getElementById: () => ({}), querySelector: () => null, body: { append() {} } }
  })
  const frame = mount(match, 'visitor', command => outbound.push(structuredClone(command)), {}, {
    spectator: true, onInterrupted: reason => errors.push(reason), onLoadFailure: assert.fail
  })
  t.after(() => frame.dispose())
  const port = { onmessage(_event: unknown) {}, postMessage(data: { type: string }) { local.push(data) }, close() {} }
  const hello = (data: string, channel: object) => accept({ data, ports: [channel], source: iframe.contentWindow, origin: 'null' })
  hello('gamelobby:load:2', { postMessage() {}, close() {} })
  hello(handshake, port)
  assert.equal(local[0].spectator, true)
  const send = (data: unknown) => port.onmessage({ data })
  return { outbound, local, errors, send, frame, verify, reject }
}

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
