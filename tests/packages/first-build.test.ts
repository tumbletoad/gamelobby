import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { firstBuild } = await import(new URL('../../scripts/first-build.mjs', import.meta.url).href)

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
