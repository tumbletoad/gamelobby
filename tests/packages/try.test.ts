import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { makeFixture } from './fixture.ts'
import { beginGameBuild } from '../../sdk/build.mjs'

test('only an explicitly trusted SDK game can start a private test host', { timeout: 45_000 }, async t => {
  const parent = await realpath(tmpdir())
  const work = await mkdtemp(join(parent, 'gamelobby-creator-'))
  t.after(async () => {
    if (dirname(await realpath(work)) === parent) await rm(work, { recursive: true, force: true })
  })
  const folder = join(work, 'My Game')
  const dist = resolve('dist')
  const prior = await stat(dist).then(s => s.ino, () => undefined)
  const finish = await beginGameBuild()
  const run = (...args: string[]) => {
    let output = ''
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/play/try-game.mjs', folder, ...args], {
      env: { ...process.env, HOST: '0.0.0.0', PORT: 'bad', TMPDIR: work, TEMP: work, TMP: work },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill() })
    const { stdout, stderr } = child
    assert.ok(stdout && stderr)
    stdout.on('data', chunk => { output += chunk })
    stderr.on('data', chunk => { output += chunk })
    const exit = once(child, 'exit')
    return { child, stdout, exit, output: () => output }
  }
  async function rejected(reason: RegExp, ...args: string[]) {
    const { exit, output } = run(...args)
    assert.equal((await exit)[0], 1, output())
    assert.match(output(), reason)
    assert.doesNotMatch(output(), /http:\/\//)
  }
  await rejected(/--trust-game/)
  await rejected(/--players/, '--trust-game=signal', '--players=1.5')
  await rejected(/--map/, '--trust-game=signal', '--map=relay')
  await rejected(/game folder containing game\.json/, '--trust-game=signal')
  await makeFixture(folder)
  const entry = join(folder, 'dist', 'index.html')
  const markup = await readFile(entry)
  await rm(entry)
  await rejected(/Build signal first/, '--trust-game=signal')
  await writeFile(entry, markup)
  await rejected(/Rebuild signal with the current GameLobby SDK\.$/m, '--trust-game=signal')
  await finish(join(folder, 'dist'))
  await rejected(/Wrong game for orbit/, '--trust-game=orbit')
  await rejected(/Unknown map.*relay.*double/, '--trust-game=signal', '--players=1', '--map=missing')
  const { child, stdout, exit, output } = run('--trust-game=signal')
  const base = await Promise.race([
    new Promise<string>(resolve => stdout.on('data', () => {
      const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(output())
      if (match) resolve(match[0])
    })),
    exit.then(() => { throw new Error(output()) })
  ])
  const { games } = await (await fetch(base + 'catalog.json')).json() as { games: { id: string }[] }
  assert.deepEqual(games.map(game => game.id), ['signal'])
  assert.match(output(), /Ctrl\+C/)
  if (process.platform === 'win32') {
    // Node's kill() on Windows terminates immediately, unlike Ctrl+C.
    child.disconnect()
  } else {
    // A terminal and npm can both deliver the interrupt. Either way the
    // folder and the host must be gone when the command exits.
    child.kill('SIGINT')
    await new Promise(resolve => setTimeout(resolve, 3))
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT')
  }
  const [code, signal] = await exit
  assert.ok(code === 0 || (process.platform !== 'win32' && signal === 'SIGINT'), output())
  await assert.rejects(fetch(base))
  assert.equal((await readdir(work)).some(name => name.startsWith('gamelobby-try-')), false)
  assert.equal(await stat(dist).then(s => s.ino, () => undefined), prior)
})
