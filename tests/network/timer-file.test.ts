import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import type { desktopWake } from '../../server/room/timer.ts'

test('only the exact desktop timer in the real resources folder can reach spawn', {
  skip: process.platform !== 'win32' || process.arch !== 'x64'
}, async t => {
  const audit = join(await realpath('.'), '.audit')
  await mkdir(audit, { recursive: true })
  assert.equal(await realpath(audit), audit)
  const dir = await mkdtemp(join(audit, 'network-timer-file-'))
  t.after(async () => {
    if (dirname(await realpath(dir)) === audit) await rm(dir, { recursive: true })
  })
  // Substitute only Electron's installation details and a recording spawn.
  // The actual filesystem and digest checks run against harmless data.
  const entry = join(dir, 'test.mjs')
  await build({
    bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: entry,
    stdin: { resolveDir: resolve('.'), contents: [
      "export { desktopWake } from './server/room/timer.ts'",
      "export { calls, runtime } from 'node:child_process'"
    ].join('\n') },
    banner: { js: 'const details = {}' },
    define: {
      'process.execPath': 'details.exe', 'process.resourcesPath': 'details.resources',
      'process.versions.electron': 'details.electron'
    },
    plugins: [{
      name: 'capture-timer-launch',
      setup(context) {
        context.onResolve({ filter: /^node:child_process$/ }, () => ({ path: 'stub', namespace: 'stub' }))
        context.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: [
          'export const calls = [], runtime = details',
          'export function spawn(...args) { calls.push(args); throw Error("No execution in tests") }'
        ].join('\n') }))
      }
    }]
  })
  const { desktopWake: wake, calls, runtime }: {
    desktopWake: typeof desktopWake
    calls: unknown[][]
    runtime: { exe: string; resources: string; electron?: string }
  } = await import(pathToFileURL(entry).href)
  const folder = join(dir, 'Game Lobby')
  const resources = join(folder, 'resources')
  const exe = join(folder, 'GameLobby.exe')
  const file = join(resources, 'gamelobby-timer.exe')
  const bytes = Buffer.from('Not an executable')
  const receipt = { size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }
  const attempt = (pin = receipt) => {
    wake(pin, new AbortController().signal)(assert.fail, assert.fail)
    return calls.splice(0)
  }
  await mkdir(resources, { recursive: true })
  Object.assign(runtime, { exe, resources, electron: 'test' })
  assert.deepEqual(attempt(), [])
  await writeFile(file, bytes)
  assert.deepEqual(attempt({ ...receipt, digest: 'c'.repeat(64) }), [])
  assert.deepEqual(attempt({ ...receipt, size: receipt.size - 1 }), [])
  const extra = { ...receipt, file }
  assert.deepEqual(attempt(extra), [])
  delete runtime.electron
  assert.deepEqual(attempt(), [])
  runtime.electron = 'test'
  runtime.exe = join(dir, 'Other.exe')
  assert.deepEqual(attempt(), [])
  for (const root of [folder, join(dir, 'gAME lOBBY')]) {
    runtime.exe = join(root, 'GameLobby.exe')
    runtime.resources = join(root, 'resources')
    assert.deepEqual(attempt(), [[join(root, 'resources', 'gamelobby-timer.exe'), [], {
      shell: false, windowsHide: true, cwd: runtime.resources, env: { SystemRoot: process.env.SystemRoot },
      stdio: ['pipe', 'pipe', 'ignore']
    }]])
  }
  const through = join(dir, 'Alias')
  await symlink(folder, through, 'junction')
  try {
    runtime.exe = join(through, 'GameLobby.exe')
    runtime.resources = join(through, 'resources')
    assert.deepEqual(attempt(), [])
  } finally { await unlink(through) }
})
