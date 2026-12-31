import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { createGame } from '../../scripts/starter.ts'
import { validateGame } from '../../scripts/manifest.ts'

async function fixture(t: TestContext) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'First game ')))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const app = join(parent, 'GameLobby test')
  const template = join(app, 'examples/first-touch')
  for (const name of ['LICENSE', 'scripts/starter.md', 'examples/first-touch']) {
    await cp(new URL('../../' + name, import.meta.url), join(app, name), {
      recursive: true, filter: path => !/^(?:\.|node_modules$|dist$)/.test(basename(path))
    })
  }
  return { app, parent, template }
}

test('the starter relocates the SDK, keeps locked tools and includes only playable sources', async t => {
  const { parent, app, template } = await fixture(t)
  for (const file of ['.env', 'src/debug.ts', 'maps/pitch/notes.md', 'art/draft.png']) {
    await writeFile(join(template, file), 'local')
  }
  const game = await createGame(app, 'club-match')
  assert.equal(game, join(parent, 'club-match'))
  const read = (file: string) => readFile(join(game, file), 'utf8')
  const manifest = JSON.parse(await read('game.json'))
  assert.equal(validateGame(manifest).id, 'club-match')
  assert.equal(manifest.name, 'Club Match')
  assert.equal(manifest.$schema, '../GameLobby test/sdk/game.schema.json')
  assert.match(await read('src/index.html'), /<title>Club Match<\/title>/)
  assert.match(await read('README.md'), /--trust-game club-match/)
  assert.ok((await read('README.md')).includes('(../GameLobby%20test/sdk/README.md)'))
  assert.equal(await read('LICENSE'), await readFile(join(app, 'LICENSE'), 'utf8'))
  assert.match(await read('.gitignore'), /node_modules\//)
  const pkg = JSON.parse(await read('package.json'))
  const lock = JSON.parse(await read('package-lock.json'))
  const before = JSON.parse(await readFile(join(template, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.name, 'club-match')
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.packages[''].name, pkg.name)
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies)
  const path = lock.packages['node_modules/gamelobby-sdk'].resolved
  assert.equal(path, '../GameLobby test/sdk')
  assert.equal(pkg.dependencies['gamelobby-sdk'], 'file:' + path)
  assert.deepEqual(lock.packages[path], before.packages['../../sdk'])
  assert(!Object.hasOwn(lock.packages, '../../sdk'))
  for (const [file, info] of Object.entries(before.packages)) {
    if (file.startsWith('node_modules/') && file !== 'node_modules/gamelobby-sdk') assert.deepEqual(lock.packages[file], info)
  }
  for (const map of manifest.maps) {
    for (const path of ['art/' + map.image, 'maps/' + map.id + '/layout.json', 'maps/' + map.id + '/view.ts']) {
      assert.deepEqual(await readFile(join(game, path)), await readFile(join(template, path)))
    }
  }
  assert(!(await readdir(game, { recursive: true })).some(file => /(?:\.env|debug\.ts|notes\.md|draft\.png)$/.test(file)))
})

test('the starter leaves invalid targets, existing folders and incomplete templates alone', async t => {
  const { parent, app, template } = await fixture(t)
  for (const id of ['..', 'bad/name', 'a\\b', 'With spaces', 'prototype', 'con', 'nul', 'lpt1', 'arena', 'first-touch']) {
    await assert.rejects(createGame(app, id))
  }
  assert.deepEqual(await readdir(parent), [basename(app)])
  const existing = join(parent, 'club-match')
  await mkdir(existing)
  await assert.rejects(createGame(app, 'club-match'), /Already exists/)
  assert.deepEqual(await readdir(existing), [])
  await writeFile(join(existing, 'game.json'), 'my rules')
  await assert.rejects(createGame(app, 'club-match'), /Already exists/)
  assert.equal(await readFile(join(existing, 'game.json'), 'utf8'), 'my rules')
  await rm(join(template, 'src/core.ts'))
  await assert.rejects(createGame(app, 'another-game'), /ENOENT/)
  assert(!(await readdir(parent)).includes('another-game'))
})
