import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { claimBuild } from '../../shared/build'

const { firstBuild, updateSaved } = await import(new URL('../../scripts/first-build.mjs', import.meta.url).href)

const desktop = join('desktop', 'out', `GameLobby-${process.platform}-${process.arch}`)
const executable = process.platform === 'win32' ? 'GameLobby.exe' : process.platform === 'darwin'
  ? 'GameLobby.app/Contents/MacOS/GameLobby' : 'GameLobby'
const resources = process.platform === 'darwin' ? 'GameLobby.app/Contents/Resources' : 'resources'

const host = 'dist/server.mjs', bundle = join(desktop, resources, 'app.asar')

async function writeOutputs(root: string, version: string, withDesktop: boolean) {
  await mkdir(join(root, 'dist'))
  for (const file of ['server.mjs', 'catalog.json', 'routes.json', 'worker.mjs']) {
    await writeFile(join(root, 'dist', file), version)
  }
  if (withDesktop) {
    await mkdir(join(root, desktop, resources), { recursive: true })
    if (process.platform === 'darwin') await mkdir(join(root, desktop, 'GameLobby.app/Contents/MacOS'))
    await writeFile(join(root, desktop, executable), version)
    await writeFile(join(root, bundle), version)
  }
}

async function setupSources(t: TestContext) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'mixed editions ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'gamelobby'), arena = join(parent, 'gamelobby-arena')
  await mkdir(join(app, 'scripts'), { recursive: true })
  await mkdir(join(app, 'sdk'))
  await mkdir(join(app, 'shared'))
  await mkdir(join(app, 'desktop/scripts'), { recursive: true })
  for (const file of [
    'scripts/check.mjs', 'scripts/first-build.mjs', 'sdk/game.schema.json',
    'shared/build.ts', 'desktop/scripts/claim.mjs'
  ]) {
    await copyFile(new URL('../../' + file, import.meta.url), join(app, file))
  }
  return { parent, app, arena }
}

test('play and update build the two projects without running development suites', async t => {
  const { parent, app, arena } = await setupSources(t)
  await mkdir(arena)
  const schema = JSON.parse(await readFile(join(app, 'sdk/game.schema.json'), 'utf8'))
  await writeFile(join(arena, 'game.json'), JSON.stringify({ id: 'arena', protocolVersion: schema.properties.protocolVersion.const }))
  const npm = join(parent, 'record.mjs')
  const history = join(parent, 'commands')
  await writeFile(npm, `
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
    import { basename } from 'node:path'
    if (process.argv[2] === 'ci') {
      for (const flag of ['--ignore-scripts', '--include=dev', '--include=optional']) {
        if (!process.argv.includes(flag)) throw new Error('Missing build installation flag ' + flag)
      }
    }
    const project = basename(process.cwd())
    const command = process.argv.slice(2).filter(arg => !arg.startsWith('-')).join(' ')
    appendFileSync(new URL('./commands', import.meta.url), project + ' ' + command + '\\n')
    if (command === 'run build' && project === 'gamelobby') {
      mkdirSync('dist', { recursive: true })
      for (const name of ['server.mjs', 'worker.mjs', 'catalog.json', 'routes.json']) writeFileSync('dist/' + name, 'fresh')
    }
  `)
  async function check(args: string[]) {
    await writeFile(history, '')
    const result = spawnSync(process.execPath, ['scripts/check.mjs', ...args], {
      cwd: app, windowsHide: true, encoding: 'utf8', env: { ...process.env, npm_execpath: npm }
    })
    assert.equal(result.status, 0, result.stderr)
    return (await readFile(history, 'utf8')).split('\n').filter(Boolean)
  }
  const projects = ['gamelobby-arena', 'gamelobby']
  const playback = projects.flatMap(name => [name + ' ci', name + ' run build'])
  assert.deepEqual(await check(['--play']), playback)
  assert.deepEqual(await check(['--play']), [])
  assert.deepEqual(await check(['--update']), playback)
  const development = projects.flatMap(name => [name + ' ci', name + ' test', name + ' run build'])
  assert.deepEqual(await check([]), development)
  assert.deepEqual(await check(['--desktop']), [...development, 'desktop ci', 'desktop run package'])
})

test('setup identifies missing or incompatible Arena sources before installing anything', async t => {
  const { parent, app, arena } = await setupSources(t)
  const npm = join(parent, 'fake npm.mjs')
  await writeFile(npm, "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('./ran', import.meta.url), 'ran')")
  const check = (args: string[], expected: RegExp) => {
    const result = spawnSync(process.execPath, ['scripts/check.mjs', ...args], {
      cwd: app, windowsHide: true, encoding: 'utf8', env: { ...process.env, npm_execpath: npm }
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, expected)
    assert.match(result.stderr, /Get the main branch of both projects\./)
    assert.equal(existsSync(join(parent, 'ran')), false)
  }
  check([], /beside gamelobby/)
  await mkdir(arena)
  await writeOutputs(app, 'saved', false)
  for (const [source, message] of [
    ['{"id":"arena","protocolVersion":1}', /different editions/],
    ['{"id":"unfinished"', /read game.json/]
  ] as const) {
    await writeFile(join(arena, 'game.json'), source)
    check([], message)
    check(['--desktop', '--play'], message)
    check(['--update'], message)
    assert.equal(await readFile(join(app, 'dist/server.mjs'), 'utf8'), 'saved')
    assert.deepEqual(await readdir(join(app, '.audit')), [])
  }
})

test('a first launch builds in isolation and publishes only the requested output', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'first build ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'gamelobby'), arena = join(parent, 'gamelobby-arena')
  for (const project of [app, arena]) {
    await mkdir(join(project, 'node_modules'), { recursive: true })
    await writeFile(join(project, 'node_modules/tool'), 'open')
    await writeFile(join(project, 'package.json'), '{}')
  }
  await mkdir(join(app, '.audit'))
  await writeFile(join(app, '.audit/notes'), 'keep')
  await writeFile(join(app, 'internet.json'), 'local only')
  await mkdir(join(app, 'parties'))
  await writeFile(join(app, 'parties/my-host'), 'a local export')
  await mkdir(join(arena, 'parties'))
  await mkdir(join(parent, 'unrelated'))
  await symlink(join(parent, 'unrelated'), join(arena, 'linked'), 'junction')
  async function build(a: string, b: string) {
    for (const project of [a, b]) {
      assert.equal(await readFile(join(project, 'package.json'), 'utf8'), '{}')
      assert.equal(existsSync(join(project, '.audit')), false)
      assert.equal(existsSync(join(project, 'node_modules')), false)
    }
    assert.equal(existsSync(join(a, 'internet.json')), false)
    assert.equal(existsSync(join(a, 'parties')), false)
    assert.equal(existsSync(join(b, 'parties')), true)
    assert.equal(existsSync(join(b, 'linked')), false)
    await writeOutputs(a, 'ready', true)
  }
  await assert.rejects(firstBuild(app, arena, false, async (a: string, b: string) => {
    await build(a, b)
    throw new Error('incomplete')
  }), /incomplete/)
  assert.equal(existsSync(join(app, 'dist')), false)
  const unexpected = () => assert.fail('Installation started despite an existing folder')
  await mkdir(join(app, 'dist'))
  await assert.rejects(firstBuild(app, arena, false, unexpected), /existing folder/)
  await writeFile(join(app, 'dist/server.mjs'), 'partial')
  await assert.rejects(firstBuild(app, arena, false, unexpected), /existing folder/)
  assert.equal(await readFile(join(app, 'dist/server.mjs'), 'utf8'), 'partial')
  await rm(join(app, 'dist'), { recursive: true })
  await firstBuild(app, arena, true, build)
  assert.equal(await readFile(join(app, desktop, executable), 'utf8'), 'ready')
  assert.equal(existsSync(join(app, 'dist')), false)
  await firstBuild(app, arena, false, build)
  assert.equal(await readFile(join(app, 'dist/server.mjs'), 'utf8'), 'ready')
  await writeFile(join(app, 'dist/server.mjs'), 'in use')
  await firstBuild(app, arena, false, unexpected)
  assert.equal(await readFile(join(app, 'dist/server.mjs'), 'utf8'), 'in use')
  for (const project of [app, arena]) assert.equal(await readFile(join(project, 'node_modules/tool'), 'utf8'), 'open')
  assert.deepEqual(await readdir(join(app, '.audit')), ['notes'])
})

test('a checkout builds from the commit even when a file is being edited', {
  skip: spawnSync('git', ['--version'], { windowsHide: true }).status !== 0
}, async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'first build & git! ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'gamelobby'), arena = join(parent, 'gamelobby-arena')
  await mkdir(app)
  await mkdir(arena)
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'core.hooksPath=.no-hooks', ...args
  ], { cwd: arena, windowsHide: true })
  git('init', '--quiet')
  await writeFile(join(arena, 'game.json'), 'committed')
  git('add', 'game.json')
  git('commit', '--no-gpg-sign', '-q', '-m', 'Test input')
  await writeFile(join(arena, 'game.json'), 'edit in progress')

  await firstBuild(app, arena, false, async (a: string, b: string) => {
    assert.equal(await readFile(join(b, 'game.json'), 'utf8'), 'committed')
    assert.equal(existsSync(join(b, '.git')), false)
    // Another launch finishes while this one is still building.
    for (const dir of [app, a]) {
      await mkdir(join(dir, 'dist'))
      await writeFile(join(dir, 'dist/server.mjs'), dir === app ? 'first' : 'second')
      for (const file of ['catalog.json', 'routes.json', 'worker.mjs']) await writeFile(join(dir, 'dist', file), '{}')
    }
  })
  assert.equal(await readFile(join(app, 'dist/server.mjs'), 'utf8'), 'first')
  assert.equal(await readFile(join(arena, 'game.json'), 'utf8'), 'edit in progress')
})

async function savedCopies(t: TestContext) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'saved games ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'gamelobby'), arena = join(parent, 'gamelobby-arena')
  await mkdir(app)
  await mkdir(arena)
  for (const project of [app, arena]) {
    await mkdir(join(project, 'node_modules'))
    await writeFile(join(project, 'node_modules/tool'), 'open')
  }
  const read = (file: string) => readFile(join(app, file), 'utf8')
  const refresh = (withDesktop: boolean) => async (root: string, game: string, packageApp: boolean) => {
    assert.equal(packageApp, withDesktop)
    assert.notEqual(root, app)
    assert.notEqual(game, arena)
    for (const project of [root, game]) assert.equal(existsSync(join(project, 'node_modules')), false)
    await writeOutputs(root, 'new', packageApp)
  }
  return { app, arena, read, refresh }
}

test('update replaces only the saved copies and keeps their predecessors', async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  const unexpected = () => assert.fail('Unexpected build')
  await assert.rejects(updateSaved(app, arena, unexpected), /no saved/i)
  await writeOutputs(app, 'one', false)
  await updateSaved(app, arena, refresh(false))
  assert.equal(await read(host), 'new')
  assert.equal(existsSync(join(app, desktop)), false)
  await firstBuild(app, arena, true, refresh(true))
  await writeFile(join(app, host), 'two')
  await writeFile(join(app, bundle), 'three')
  await updateSaved(app, arena, refresh(true))
  assert.deepEqual(await Promise.all([read(host), read(bundle)]), ['new', 'new'])
  const backups = await readdir(join(app, '.audit'))
  assert.equal(backups.length, 2)
  const older = await Promise.all(backups.map(dir => read(join('.audit', dir, host))))
  assert.deepEqual([...older].sort(), ['one', 'two'])
  assert.equal(await read(join('.audit', backups[older.indexOf('two')], bundle)), 'three')
  for (const project of [app, arena]) {
    assert.equal(await readFile(join(project, 'node_modules/tool'), 'utf8'), 'open')
  }
})

test('a slower update cannot overwrite a completed update to the same folders', async t => {
  const { app, arena, read } = await savedCopies(t)
  await writeOutputs(app, 'initial', true)
  const versions = () => Promise.all([read(host), read(bundle)])
  await assert.rejects(updateSaved(app, arena, async (slow: string) => {
    await writeOutputs(slow, 'older', true)
    await updateSaved(app, arena, (fast: string) => writeOutputs(fast, 'latest', true))
    assert.deepEqual(await versions(), ['latest', 'latest'])
  }), /changed during setup/i)
  assert.deepEqual(await versions(), ['latest', 'latest'])
  assert.equal((await readdir(join(app, '.audit'))).length, 1)
})

test('an update rebuilds an installed Windows timer until the player opts out', {
  skip: process.platform !== 'win32'
}, async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  const timer = join(desktop, resources, 'gamelobby-timer.exe')
  await writeOutputs(app, 'old', true)
  await writeFile(join(app, timer), 'old helper')
  const generate = async (root: string, game: string, pack: boolean, withTimer: boolean) => {
    assert.equal(withTimer, true)
    assert.equal(existsSync(join(root, timer)), false)
    await refresh(true)(root, game, pack)
  }
  await assert.rejects(updateSaved(app, arena, generate), /missing.*timer/i)
  assert.deepEqual(await Promise.all([read(host), read(bundle), read(timer)]), ['old', 'old', 'old helper'])
  await updateSaved(app, arena, async (root: string, game: string, pack: boolean, withTimer: boolean) => {
    await generate(root, game, pack, withTimer)
    await writeFile(join(root, timer), 'compiled now')
  })
  assert.equal(await read(timer), 'compiled now')
  await updateSaved(app, arena, async (root: string, game: string, pack: boolean, withTimer: boolean) => {
    assert.equal(withTimer, false)
    await refresh(true)(root, game, pack)
  }, { withoutTimer: true })
  assert.equal(existsSync(join(app, timer)), false)
  const backups = await readdir(join(app, '.audit'))
  assert.deepEqual((await Promise.all(backups.map(dir => read(join('.audit', dir, timer))))).sort(), ['compiled now', 'old helper'])
})

test('a change of timer during an update keeps the newer desktop in place', {
  skip: process.platform !== 'win32'
}, async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  await writeOutputs(app, 'old', true)
  const timer = join(desktop, resources, 'gamelobby-timer.exe')
  await assert.rejects(updateSaved(app, arena, async (root: string, game: string, pack: boolean, withTimer: boolean) => {
    assert.equal(withTimer, false)
    await refresh(true)(root, game, pack)
    await writeFile(join(app, timer), 'fresh install')
  }), /changed during setup/i)
  assert.deepEqual(await Promise.all([read(host), read(bundle), read(timer)]), ['old', 'old', 'fresh install'])
})

test('update validates both outputs before swapping and rolls back a failed move', async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  await writeOutputs(app, 'old', true)
  const unchanged = async () => assert.deepEqual(await Promise.all([read(host), read(bundle)]), ['old', 'old'])
  await assert.rejects(updateSaved(app, arena, async () => { throw new Error('test failed') }), /test failed/)
  await unchanged()
  await assert.rejects(updateSaved(app, arena, (root: string) => writeOutputs(root, 'new', false)), /missing build/i)
  await unchanged()
  const rename = fs.rename
  let published = 0
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if ((to === join(app, 'dist') || to === join(app, desktop)) && ++published === 2) {
      throw new Error('second move blocked')
    }
    return rename(from, to)
  })
  await assert.rejects(updateSaved(app, arena, refresh(true)), /second move blocked/)
  assert.ok(published >= 2)
  await unchanged()
})

test('update leaves an incomplete folder or a link to another installation in place', async t => {
  const { app, arena, read } = await savedCopies(t)
  const unexpected = () => assert.fail('Unexpected build')
  await writeOutputs(app, 'old', false)
  await mkdir(join(app, desktop), { recursive: true })
  await assert.rejects(updateSaved(app, arena, unexpected), /incomplete/i)
  assert.equal(await read(host), 'old')
  await rm(join(app, desktop), { recursive: true })
  const other = join(arena, 'other')
  await mkdir(other)
  await symlink(other, join(app, desktop), 'junction')
  await assert.rejects(updateSaved(app, arena, unexpected), /local|link/i)
  assert.deepEqual(await readdir(other), [])
  assert.equal(await read(host), 'old')
})

test('an app-only update respects another installer and leaves the LAN host uninstalled', async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  await firstBuild(app, arena, true, refresh(true))
  await writeFile(join(app, bundle), 'old')
  // A concurrent desktop packager uses its process ID as the claim.
  const guard = join(app, 'desktop/build/claims/app', String(process.ppid))
  await mkdir(join(app, 'desktop/build/claims/app'), { recursive: true })
  await writeFile(guard, '')
  await assert.rejects(updateSaved(app, arena, refresh(true)), /already writing the desktop/)
  assert.equal(await read(bundle), 'old')
  assert.deepEqual(await readdir(join(app, 'desktop/build/claims/app')), [String(process.ppid)])
  await rm(guard)
  await updateSaved(app, arena, refresh(true))
  await firstBuild(app, arena, true, () => assert.fail('Unexpected rebuild'))
  assert.equal(await read(bundle), 'new')
  assert.equal(existsSync(join(app, 'dist')), false)
})

test('another architecture cannot silently keep launching a stale Windows build', {
  skip: process.platform !== 'win32'
}, async t => {
  const { app, arena, read } = await savedCopies(t)
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  await writeOutputs(app, 'old', true)
  await mkdir(join(app, 'desktop', 'out', 'GameLobby-win32-' + other))
  await assert.rejects(updateSaved(app, arena, () => assert.fail('Unexpected build')), /other Windows build/)
  assert.equal(await read(host), 'old')
  assert.equal(await read(bundle), 'old')
})

test('a LAN host starting during an update prevents either saved copy changing', async t => {
  const { app, arena, read, refresh } = await savedCopies(t)
  await writeOutputs(app, 'old', true)
  let stop: (() => void) | undefined
  try {
    await assert.rejects(updateSaved(app, arena, async (root: string, game: string, desktopBuild: boolean) => {
      await refresh(true)(root, game, desktopBuild)
      stop = claimBuild(join(app, 'dist'), 'host')
      assert.ok(stop)
    }), /Stop the running GameLobby host/)
    assert.equal(await read(host), 'old')
    assert.equal(await read(bundle), 'old')
    assert.equal((await readdir(join(app, '.audit'))).length, 1)
  } finally { stop?.() }
  await updateSaved(app, arena, refresh(true))
  assert.equal(await read(host), 'new')
  assert.equal(await read(bundle), 'new')
  const release = claimBuild(join(app, 'dist'), 'host')
  assert.ok(release)
  release()
})
