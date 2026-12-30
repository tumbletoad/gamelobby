import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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
    import { connect, protocolVersion, type GameSession } from 'gamelobby-sdk'
    async function play() {
      const session: GameSession = await connect()
      document.title = session.match.gameId + protocolVersion
      session.onStart(() => session.send(Uint8Array.of(1)))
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
      strict: true, noEmit: true, verbatimModuleSyntax: true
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
