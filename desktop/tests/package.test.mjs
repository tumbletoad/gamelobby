import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { pack } from '../scripts/package.mjs'

test('packs without touching the temporary files of other builds', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gamelobby-pack-')), before = { ...process.env }
  // This is no address, so the packager stops after it made room, before it looks in a cache or on the network.
  const env = { TMPDIR: home, TEMP: home, TMP: home, npm_config_electron_mirror: 'no address/' }
  t.after(async () => {
    for (const name of Object.keys(env)) delete process.env[name]
    Object.assign(process.env, before)
    await rm(home, { recursive: true, force: true })
  })
  const other = join(home, 'electron-packager/win32-x64-template-other'), app = join(home, 'app')
  await mkdir(other, { recursive: true })
  await mkdir(app)
  await writeFile(join(other, 'work'), 'unfinished')
  await writeFile(join(app, 'package.json'), '{"name":"probe","version":"1.0.0","main":"main.mjs"}')
  // Settings of this computer or of npm could name another download.
  for (const name of Object.keys(process.env)) if (/electron_/i.test(name)) delete process.env[name]
  Object.assign(process.env, env)
  // What the packager empties at its start.
  const emptied = [], { rm: remove } = fs.promises
  t.mock.method(fs.promises, 'rm', (path, options) => {
    if (basename(String(path)) === 'electron-packager') emptied.push(dirname(path))
    return remove(path, options)
  })
  const both = [1, 2].map(n => assert.rejects(pack(app, join(home, 'out' + n)), error => error.code === 'ERR_INVALID_URL' && error.input.startsWith('no address/')))
  await Promise.all(both)
  assert.equal(emptied.length, 2)
  assert.equal(new Set([home, ...emptied]).size, 3, 'each package has a folder of its own')
  assert.equal(await readFile(join(other, 'work'), 'utf8'), 'unfinished')
  assert.deepEqual((await readdir(home)).sort(), ['app', 'electron-packager'], 'and leaves nothing of its own')
})
