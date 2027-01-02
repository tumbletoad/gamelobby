import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import ts from 'typescript'

test('strict games can import the SDK without the lobby compiler settings or a DOM on the host', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gamelobby-creator-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  await cp('sdk', join(root, 'node_modules/gamelobby-sdk'), { recursive: true })
  const client = join(root, 'core.ts')
  await writeFile(client, `
    import { connect, hasMode, protocolVersion, resolveMode, type Catalog, type GameSession } from 'gamelobby-sdk'
    function select(catalog: Catalog, id: string | number) {
      if (!hasMode(catalog, id)) {
        // An unknown ID can still be a string.
        const missing: typeof id = 'unlisted'
        return missing
      }
      const map = { ...catalog.games[0]!.maps[0]!, teamScoreLabel: 'Points' }
      const active = resolveMode(map, String(id))!
      const bytes: number = active.bytes
      // An individual alternative has no label even if the original team rules require it.
      const absent: typeof active.teamScoreLabel = undefined
      return { bytes, absent }
    }
    async function play() {
      const session: GameSession = await connect()
      document.title = session.match.gameId + protocolVersion
      session.onStart(() => session.send(Uint8Array.of(1)))
      session.progress(0.5)
      window.addEventListener('error', session.failed)
      window.addEventListener('webglcontextlost', () => session.failed('graphics'))
      session.ready()
    }
    void play()
  `)
  const server = join(root, 'authority.ts')
  await writeFile(server, `
    import type { AuthorityFactory, Scores, Match } from 'gamelobby-sdk/authority'
    export const createAuthority: AuthorityFactory = (match: Match, output) => ({
      tickRate: 30,
      tick() {},
      input(id) {
        const points: Scores = { [id]: 1 }
        output.finish(points, {}, id)
      }
    })
  `)
  function check(file: string, module: ts.ModuleKind, moduleResolution: ts.ModuleResolutionKind, lib: string[]) {
    const program = ts.createProgram([file], {
      module, moduleResolution, target: ts.ScriptTarget.ES2022, lib, types: [],
      strict: true, noUncheckedIndexedAccess: true, noEmit: true, verbatimModuleSyntax: true
    })
    const errors = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    assert.deepEqual(errors, [])
  }
  check(client, ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler, ['lib.es2022.d.ts', 'lib.dom.d.ts'])
  check(server, ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext, ['lib.es2022.d.ts'])
  const result = await build({ entryPoints: [client], platform: 'browser', format: 'iife', bundle: true, write: false })
  new Script(result.outputFiles[0].text)
  assert.match(result.outputFiles[0].text, /gamelobby:connect:2/)
})

// Run the actual browser bundle in an isolated realm with a real MessageChannel.
async function clientHarness(t: TestContext) {
  const bundle = await build({ entryPoints: ['sdk/index.ts'], platform: 'browser', format: 'iife',
    globalName: 'sdk', bundle: true, write: false })
  const code = new Script(bundle.outputFiles[0].text + '\nsdk.connect()')
  return (receive: (event: MessageEvent) => void, spectator?: true) => {
    const parent = {
      postMessage(_hello: string, _origin: string, [port]: MessagePort[]) {
        t.after(() => port.close())
        port.onmessage = receive
        port.postMessage({ type: 'init', selfId: 'player', match: {}, localSettings: {}, assets: {}, spectator })
      }
    }
    return code.runInNewContext({
      window: {}, parent, document: new EventTarget(), MessageChannel, setTimeout, clearTimeout
    })
  }
}

test('a spectator can prepare but cannot send input, even by changing the returned object', { timeout: 10_000 }, async t => {
  const open = await clientHarness(t)
  const messages: string[] = []
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const session = await open(({ data }) => {
    messages.push(data.type)
    if (data.type === 'ready') finish()
  }, true)
  assert.equal(session.spectator, true)
  session.send(Uint8Array.of(42))
  delete session.spectator
  session.send(Uint8Array.of(1))
  session.ready()
  await done
  assert.deepEqual(messages, ['ready'])
})

test('measured preparation sends only increasing percentages and stops after ready or failure', { timeout: 10_000 }, async t => {
  const open = await clientHarness(t)
  for (const end of ['ready', 'failed', 'complete'] as const) {
    const reports: number[] = []
    let finished!: () => void
    const done = new Promise<void>(resolve => { finished = resolve })
    const session = await open(({ data }) => {
      if (data.type === 'preparing') reports.push(data.percent)
      if (data.type === 'data') finished()
    })
    for (const fraction of [null, '0', NaN, -1, 0, 0, 0.29, 0.2999, 0.3, 0.2, 0.3, 1.1, Infinity, 0.99999]) {
      session.progress(fraction)
    }
    if (end === 'complete') session.progress(1)
    session[end === 'failed' ? 'failed' : 'ready']()
    session.progress(1)
    // Wait for the port to deliver every earlier message in order.
    session.send(Uint8Array.of(1))
    await done
    assert.deepEqual(reports, end === 'complete' ? [0, 29, 30, 99, 100] : [0, 29, 30, 99])
  }
})

test('only the graphics category reaches the local frame, never a callback argument', { timeout: 10_000 }, async t => {
  const open = await clientHarness(t)
  const entries = [undefined, 'graphics', 'Graphics', 'timeout', new Error('device detail'), { unsafe() {} }]
  for (const reason of entries) {
    let resolve!: (value: unknown) => void
    const result = new Promise<unknown>(done => { resolve = done })
    const session = await open(event => resolve(event.data))
    session.failed(reason)
    assert.deepEqual(await result, reason === 'graphics' ? { type: 'failed', reason } : { type: 'failed' })
  }
})
