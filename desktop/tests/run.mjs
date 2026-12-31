import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { claim, stage } from '../scripts/build.mjs'
import { pack } from '../scripts/package.mjs'
import { buildTimer } from '../scripts/timer.mjs'

const root = join(import.meta.dirname, '..')
const work = join(root, 'build/test')
const withTimer = process.argv.includes('--with-timer')
const packaged = withTimer || process.argv.includes('--packaged')

await claim('test')
await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
await mkdir(join(work, 'shots'), { recursive: true })
await cp(join(root, 'tests/lobby'), join(work, 'lobby'), { recursive: true })
await build({ entryPoints: [join(root, 'tests/lobby/server.mjs')], outfile: join(work, 'lobby/server.mjs'), allowOverwrite: true,
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  banner: { js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);" } })
const timer = withTimer && await buildTimer(join(work, 'timer'))
await stage(join(work, 'lobby'), join(work, 'app'), { timer: timer?.receipt })
// A path with spaces, as many have.
const folder = packaged && await pack(join(work, 'app'), join(work, 'a package'), timer ? [timer.file] : [])
const electron = (await import('electron')).default
const command = !folder ? [electron, join(work, 'app')]
  : [join(folder, { win32: 'GameLobby.exe', darwin: 'GameLobby.app/Contents/MacOS/GameLobby', linux: 'GameLobby' }[process.platform])]

const only = process.argv.slice(2).filter(a => !a.startsWith('--'))
const files = (await readdir(join(root, 'tests'))).filter(f => f.endsWith('.test.mjs') && (!only.length || only.some(o => f.startsWith(o))))
const tests = spawn(process.execPath, ['--test', '--test-concurrency=3', '--test-timeout=60000', ...files.map(f => join(root, 'tests', f))],
  { stdio: 'inherit', env: { ...process.env, GAMELOBBY_COMMAND: JSON.stringify(command), GAMELOBBY_TIMER: withTimer ? '1' : '' } })
tests.once('exit', code => { process.exitCode = code ?? 1 })
