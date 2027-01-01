import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Hold a real client between two frames. The host can score faster than a screen can redraw.
test('First Touch passes to the player on screen, even as the host changes turns', { timeout: 5000 }, async () => {
  const root = 'examples/first-touch/'
  const { outputFiles } = await build({
    entryPoints: [root + 'src/core.ts'], bundle: true, write: false, format: 'cjs',
    external: ['gamelobby-sdk']
  })
  const layout = await readFile(root + 'maps/pitch/layout.json')
  const points: [number, number][] = JSON.parse(layout.toString())
  const sent: number[][] = []
  const drawn: number[] = []
  const events = new EventTarget()
  let start!: () => void, message!: (from: string, data: Uint8Array) => void, paint!: (time: number) => void
  const session = {
    selfId: 'p', match: { players: [{ id: 'p', settings: { marker: 'arrow' } }] },
    localSettings: { pass: 'Space' }, asset: () => layout,
    onStart: (fn: typeof start) => { start = fn },
    onMessage: (fn: typeof message) => { message = fn },
    send: (bytes: Uint8Array) => sent.push([...bytes])
  }
  const listen = events.addEventListener.bind(events)
  const canvas = {
    clientWidth: 1100, clientHeight: 760,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1100, height: 760 }),
    addEventListener: listen, setAttribute() {},
    getContext: () => new Proxy({}, { get: () => () => ({ width: 10, addColorStop() {} }) })
  }
  const view = (_pen: unknown, scene: { snapshot: { target: number } }) => drawn.push(scene.snapshot.target)
  await new Promise<void>((ready, failed) => {
    runInNewContext(outputFiles[0].text + '\nopenMatch(view, {})', {
      view, module: { exports: {} }, document: { querySelector: () => canvas },
      require: () => ({ connect: () => ({ ...session, ready, failed }) }),
      performance, TextDecoder, devicePixelRatio: 1, matchMedia: () => ({ matches: true }),
      addEventListener: listen, requestAnimationFrame: (fn: typeof paint) => { paint = fn }
    })
  })
  start()
  const turn = (target: number, holder: number) => message('server', new TextEncoder().encode(JSON.stringify({
    turn: target, holder, target, wait: { p: 0 }, scores: { p: 0 }
  })))
  function tap(index: number, dx: number, dy: number) {
    const [x, y] = points[index], scale = 1 + y / 1500
    events.dispatchEvent(Object.assign(new Event('pointerdown'), {
      isPrimary: true, pointerType: 'touch', button: 0,
      clientX: 550 + x + dx * scale, clientY: 380 + y + dy * scale
    }))
  }
  turn(0, 3)
  paint(16)
  turn(1, 0)
  events.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Space' }))
  tap(0, 0, -80)
  assert.deepEqual(drawn, [0])
  assert.deepEqual(sent, [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], 'Both actions still belong to turn zero')

  paint(32)
  tap(1, 58, -175)
  assert.deepEqual(drawn, [0, 1])
  assert.deepEqual(sent[2], [0, 0, 0, 1, 1], 'The raised hand belongs to the new receiver')
})
