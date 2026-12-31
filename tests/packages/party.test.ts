import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { beginGameBuild } from '../../sdk/build.mjs'
import { makeFixture } from './fixture.ts'

test('packing a private party checks every game and preserves other hosts', { timeout: 60_000 }, async t => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'Friends & games! ')))
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const games = ['One', 'Game two']
  const script = resolve('scripts/pack-party.mjs')
  const launcher = import.meta.resolve('tsx')
  const parent = join(tmp, 'parties')
  const options = { cwd: tmp, windowsHide: true, encoding: 'utf8' as const, timeout: 15_000 }
  function pack(ok: boolean, ...args: string[]) {
    const result = spawnSync(process.execPath, ['--import', launcher, script, ...args], options)
    const text = result.stdout + result.stderr
    assert.equal(result.status, ok ? 0 : 1, text)
    assert.doesNotMatch(text, /http:\/\//)
    return text
  }
  const first = [games[0], '--trust-game=signal']
  const both = [...first, games[1], '--trust-game', 'orbit']
  // The target may be a checkout already serving the normal game.
  await mkdir(join(tmp, 'dist'))
  await writeFile(join(tmp, 'dist/server.mjs'), 'still in use')
  assert.match(pack(true, '--help'), /--trust-game/)
  assert.match(pack(false, ...first, games[1]), /--trust-game/)
  assert.match(pack(false, ...both, '--lan'), /--lan/)
  assert.match(pack(false, ...first), /game folder containing game.json/)
  await makeFixture(join(tmp, games[0]), 'signal')
  const finish0 = await beginGameBuild(join(tmp, games[0]))
  // Staging and serving the lobby must not run a simulation.
  await appendFile(join(tmp, games[0], 'dist/authority.mjs'), '\nthrow Error("simulation loaded too soon")')
  await finish0(join(tmp, games[0], 'dist'))
  await makeFixture(join(tmp, games[1]), 'orbit')
  const finish1 = await beginGameBuild(join(tmp, games[1]))
  assert.match(pack(false, ...first, games[1], '--trust-game', 'other'), /Wrong game for other/)
  assert.match(pack(false, ...both), /Rebuild orbit with the current GameLobby SDK/)
  assert.match(pack(false, ...first, ...first), /Duplicate game ID/)
  assert.deepEqual(await readdir(parent), [])
  await finish1(join(tmp, games[1], 'dist'))
  const select = (...args: string[]) => {
    const text = pack(true, ...args)
    const match = /node parties\/(party-[A-Za-z0-9]+)\/play.mjs/.exec(text)
    assert.ok(match, text)
    assert.match(text, /--lan/)
    return join(parent, match[1])
  }
  const edition = select(...both)
  const manifest = join(edition, 'dist/catalog.json')
  const catalog = JSON.parse(await readFile(manifest, 'utf8'))
  assert.deepEqual(catalog.games.map((game: { id: string }) => game.id), ['signal', 'orbit'])
  const next = select(...first)
  assert.notEqual(next, edition)
  assert.equal(JSON.parse(await readFile(join(next, 'dist/catalog.json'), 'utf8')).games.length, 1)
  const host = join(tmp, 'moved')
  await rename(edition, host)
  const help = spawnSync(process.execPath, [join(host, 'play.mjs'), '--help'], options)
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--lan/)
  assert.doesNotMatch(help.stdout, /http:\/\//)
  const invalid = spawnSync(process.execPath, [join(host, 'play.mjs'), '--wrong'], options)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /--wrong/)
  // No game folders, dependencies or checkout are needed at run time.
  await rm(join(tmp, games[0]), { recursive: true })
  await rm(join(tmp, games[1]), { recursive: true })
  const child = spawn(process.execPath, [join(host, 'play.mjs')], {
    ...options, env: { ...process.env, HOST: '192.0.2.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill() })
  const exit = once(child, 'exit')
  try {
    const [line] = await Promise.race([once(child.stdout!, 'data'), exit.then(() => { throw Error('Host failed') })])
    const base = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(line))?.[0]
    assert.ok(base)
    assert.deepEqual(await (await fetch(base + 'catalog.json')).json(), catalog)
    assert.equal((await fetch(base + 'game-0.mjs')).status, 404)
  } finally { child.kill(); await exit }
  assert.equal(await readFile(join(tmp, 'dist/server.mjs'), 'utf8'), 'still in use')
})

test('a party export never follows a linked output directory', async t => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'Party output ')))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  await mkdir(join(tmp, 'elsewhere'))
  await symlink(join(tmp, 'elsewhere'), join(tmp, 'parties'), 'junction')
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('scripts/pack-party.mjs'),
    'fixture', '--trust-game', 'signal'], { cwd: tmp, windowsHide: true, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /local output directory/)
  assert.deepEqual(await readdir(join(tmp, 'elsewhere')), [])
})
