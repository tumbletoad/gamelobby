import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { firstBuild } = await import(new URL('../../scripts/first-build.mjs', import.meta.url).href)

test('setup identifies missing or incompatible Arena sources before installing anything', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'mixed editions ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'gamelobby'), arena = join(parent, 'gamelobby-arena')
  await mkdir(join(app, 'scripts'), { recursive: true })
  await mkdir(join(app, 'sdk'))
  for (const file of ['scripts/check.mjs', 'scripts/first-build.mjs', 'sdk/game.schema.json']) {
    await copyFile(new URL('../../' + file, import.meta.url), join(app, file))
  }
  const npm = join(parent, 'fake npm.mjs')
  await writeFile(npm, "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('./ran', import.meta.url), 'ran')")
  const check = (args: string[], expected: RegExp) => {
    const result = spawnSync(process.execPath, ['scripts/check.mjs', ...args], {
      cwd: app, windowsHide: true, encoding: 'utf8', env: { ...process.env, npm_execpath: npm }
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, expected)
    assert.match(result.stderr, /playtest\/second-edition/)
    assert.equal(existsSync(join(parent, 'ran')), false)
  }
  check([], /beside gamelobby/)
  await mkdir(arena)
  for (const [source, message] of [
    ['{"id":"arena","protocolVersion":1}', /different editions/],
    ['{"id":"unfinished"', /read game.json/]
  ] as const) {
    await writeFile(join(arena, 'game.json'), source)
    check([], message)
    check(['--desktop', '--play'], message)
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
  const desktop = join('desktop', 'out', `GameLobby-${process.platform}-${process.arch}`)
  const executable = process.platform === 'win32' ? 'GameLobby.exe' : process.platform === 'darwin'
    ? 'GameLobby.app/Contents/MacOS/GameLobby' : 'GameLobby'
  const resources = process.platform === 'darwin' ? 'GameLobby.app/Contents/Resources' : 'resources'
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
    await mkdir(join(a, desktop, resources), { recursive: true })
    if (process.platform === 'darwin') await mkdir(join(a, desktop, 'GameLobby.app/Contents/MacOS'))
    await writeFile(join(a, desktop, executable), 'ready')
    await writeFile(join(a, desktop, resources, 'app.asar'), 'ready')
    await mkdir(join(a, 'dist'))
    await writeFile(join(a, 'dist/server.mjs'), 'ready')
    for (const file of ['catalog.json', 'routes.json', 'worker.mjs']) await writeFile(join(a, 'dist', file), '{}')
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
