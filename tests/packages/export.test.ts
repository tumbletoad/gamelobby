import assert from 'node:assert/strict'
import { appendFile, copyFile, mkdtemp, readFile, readdir, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { publishHost } from '../../scripts/publish'
import { stageDesktop, stageRelay, verifyRelease } from '../../scripts/release'
import { digest } from '../../scripts/site'
import { releaseId, stage } from '../../scripts/stage'
import type { Route } from '../../server/assets'
import { makeFixture } from './fixture'

test('large core and map assets survive both exports with exact counts and integrity checks', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gamelobby-large-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const game = await makeFixture(join(root, 'game'))
  const dist = join(root, 'dist')
  // Sparse files exercise real decoded sizes without committing large fixtures.
  await truncate(join(game.root, 'dist/core/media/fixture.bin'), 100_000_001)
  await truncate(join(game.root, 'dist/maps/relay/fixture.bin'), 100_000_002)
  const catalog = await stage(dist, [game])
  assert.ok(catalog.games[0].coreBytes > 100_000_001)
  assert.ok(catalog.games[0].maps[0].bytes > 100_000_002)
  const routes: Record<string, Route> = JSON.parse(await readFile(join(dist, 'routes.json'), 'utf8'))
  const large = Object.values(routes).filter(r => r.bytes > 100_000_000)
  assert.deepEqual(large.map(r => r.bytes).sort(), [100_000_001, 100_000_002])
  assert.ok(large.every(r => r.gzip && r.stored < r.bytes))
  for (const [folder, exportTo] of [['desktop', stageDesktop], ['relay', stageRelay]] as const) {
    const out = join(root, folder)
    assert.deepEqual(await exportTo(out, dist), catalog)
    for (const { file } of large) assert.deepEqual(await readFile(join(out, file)), await readFile(join(dist, file)))
  }
  large[0].bytes--
  await writeFile(join(dist, 'routes.json'), JSON.stringify(routes))
  await assert.rejects(verifyRelease(dist), /Damaged release file/)
})

test('a damaged worker cannot replace a working host', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gamelobby-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const game = await makeFixture(join(root, 'game'))
  const dist = join(root, 'dist')
  const first = await publishHost(root, next => stage(next, [game]))

  await appendFile(join(game.root, 'dist/authority.mjs'), '\n// New authority\n')
  await assert.rejects(publishHost(root, async next => {
    const staged = await stage(next, [game])
    assert.notEqual(staged.revision, first.revision)
    await appendFile(join(next, 'worker.mjs'), '\n')
    return staged
  }), /Rebuild GameLobby/)
  assert.deepEqual(await verifyRelease(dist), first)
  const updated = await publishHost(root, next => stage(next, [game]))
  assert.notEqual(updated.revision, first.revision)
  assert.deepEqual(await verifyRelease(dist), updated)
})

test('operator packaging requires the same relay, host, worker and game modules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gamelobby-matched-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dist = join(root, 'dist')
  const out = join(root, 'out')
  const catalog = await stage(dist, [await makeFixture(join(root, 'game'))])
  const path = join(dist, 'release.json')
  const manifest = await readFile(path, 'utf8')
  assert.equal(releaseId(manifest), catalog.revision)
  assert.deepEqual(await verifyRelease(dist), catalog)
  const report: string[] = []
  assert.deepEqual(await stageRelay(out, dist, line => report.push(line)), catalog)
  assert.ok(report.some(line => line.includes(catalog.revision)))
  assert.ok(report.some(line => line.includes(catalog.games[0].version) &&
    line.includes(JSON.parse(manifest).packages[0].authority)))
  assert.deepEqual((await readdir(out)).sort(), ['catalog.json', 'relay.mjs', 'routes.json', 'site'])
  const relay = await readFile(join(out, 'relay.mjs'))
  assert.equal(digest(relay), JSON.parse(manifest).processes.relay)

  // A browser player, the operator and the host each get a different bundle.
  const [ours, ws, preact] = await Promise.all(['LICENSE', 'node_modules/ws/LICENSE', 'node_modules/preact/LICENSE']
    .map(file => readFile(file, 'utf8')))
  const routes = JSON.parse(await readFile(join(out, 'routes.json'), 'utf8'))
  const route: Route = routes['/app.js']
  const stored = await readFile(join(out, route.file))
  const web = route.gzip ? gunzipSync(stored) : stored
  for (const data of [relay, await readFile(join(dist, 'server.mjs')), await readFile(join(dist, 'worker.mjs'))]) {
    assert.ok(data.includes(ours) && data.includes(ws))
  }
  assert.ok(web.includes(ours) && web.includes(preact))

  assert.ok(!(await readdir(dist)).includes('relay.mjs'))
  for (const module of ['server.mjs', 'worker.mjs', 'game-0.mjs', 'release.json']) {
    const saved = await readFile(join(dist, module))
    await appendFile(join(dist, module), '\n')
    await assert.rejects(verifyRelease(dist), /Rebuild GameLobby/)
    await assert.rejects(stageRelay(join(root, 'different-' + module), dist), /Rebuild GameLobby/)
    await assert.rejects(stageDesktop(join(root, 'desktop-' + module), dist), /Rebuild GameLobby/)
    await writeFile(join(dist, module), saved)
  }
  // An operator-only source change can leave both the host and the game untouched.
  const previous = JSON.parse(manifest)
  previous.processes.relay = previous.processes.worker
  await writeFile(path, JSON.stringify(previous))
  const revision = releaseId(JSON.stringify(previous))
  await writeFile(join(dist, 'catalog.json'), JSON.stringify({ ...catalog, revision }))
  await assert.rejects(stageRelay(join(root, 'old-relay'), dist), /Rebuild GameLobby/)
})

test('both exporters explain how to recover from incomplete releases and an old loader', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gamelobby-incomplete-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dist = join(root, 'dist')
  const catalog = await stage(dist, [await makeFixture(join(root, 'game'))])
  const routes = JSON.parse(await readFile(join(dist, 'routes.json'), 'utf8'))
  let count = 0
  for (const file of ['worker.mjs', 'game-0.mjs', 'catalog.json', 'routes.json', routes['/app.js'].file]) {
    const path = join(dist, file)
    const original = await readFile(path)
    for (const pack of [stageRelay, stageDesktop]) {
      await rm(path)
      await assert.rejects(pack(join(root, String(++count)), dist), /Rebuild GameLobby/)
      await writeFile(path, original.subarray(0, 3))
      await assert.rejects(pack(join(root, String(++count)), dist), /Rebuild GameLobby/)
      await writeFile(path, original)
    }
  }
  const path = join(dist, 'release.json')
  const release = JSON.parse(await readFile(path, 'utf8'))
  assert.match(release.packaging, /^[a-zA-Z0-9+/]{64}$/)
  release.packaging = digest('older packaging inputs')
  const revision = releaseId(JSON.stringify(release))
  await writeFile(path, JSON.stringify(release))
  await writeFile(join(dist, 'catalog.json'), JSON.stringify({ ...catalog, revision }))
  for (const pack of [stageRelay, stageDesktop]) {
    await assert.rejects(pack(join(root, String(++count)), dist), /loader or SDK/)
  }
})

test('a desktop export from the desktop folder gets a complete host with only registered files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gamelobby-desktop-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dist = join(root, 'dist')
  const out = join(root, 'out')
  const catalog = await stage(dist, [await makeFixture(join(root, 'one')), await makeFixture(join(root, 'two'), 'orbit')])
  await writeFile(join(dist, 'unused.mjs'), 'unlisted')
  await writeFile(join(dist, 'site/config.json'), 'unlisted')
  await writeFile(join(dist, 'relay.mjs'), 'unlisted')
  const here = process.cwd()
  try {
    process.chdir('desktop')
    assert.deepEqual(await stageDesktop(out, dist), catalog)
  } finally {
    process.chdir(here)
  }
  const files = ['catalog.json', 'game-0.mjs', 'game-1.mjs', 'release.json', 'routes.json', 'server.mjs', 'worker.mjs']
  assert.deepEqual((await readdir(out)).sort(), [...files, 'site'].sort())
  const routes: Record<string, Route> = JSON.parse(await readFile(join(dist, 'routes.json'), 'utf8'))
  const site = new Set(Object.values(routes).map(r => r.file))
  assert.equal((await readdir(join(out, 'site'))).length, site.size)
  for (const file of [...files, ...site]) {
    assert.deepEqual(await readFile(join(out, file)), await readFile(join(dist, file)))
  }
  await assert.rejects(stageDesktop(out, dist), /empty directory/)
  // The ownership index belongs to the release, even if a different JSON file is valid.
  const mislabelled = { ...routes, '/files.json': routes['/cores.json'] }
  await writeFile(join(dist, 'routes.json'), JSON.stringify(mislabelled))
  await assert.rejects(stageDesktop(join(root, 'wrong-files'), dist), /Rebuild GameLobby/)
  await assert.rejects(stageRelay(join(root, 'wrong-files-relay'), dist), /Rebuild GameLobby/)
  // Both files still have the right digests, but they describe the wrong maps.
  const [a, b] = Object.keys(routes).filter(path => path.endsWith('/package.json'))
  const mixed = { ...routes, [a]: routes[b], [b]: routes[a] }
  await writeFile(join(dist, 'routes.json'), JSON.stringify(mixed))
  await assert.rejects(stageDesktop(join(root, 'mixed-app'), dist), /Rebuild GameLobby/)
  await assert.rejects(stageRelay(join(root, 'mixed-relay'), dist), /Rebuild GameLobby/)
  await rm(join(dist, 'release.json'))
  await assert.rejects(stageDesktop(join(root, 'old'), dist), /npm run build/)
})

test('the relay gets only the registered files from one complete release', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gamelobby-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dist = join(root, 'dist')
  const out = join(root, 'out')
  const game = await makeFixture(join(root, 'game'))
  const catalog = await stage(dist, [game])
  await writeFile(join(dist, 'site/operator.json'), 'unlisted')
  await writeFile(join(dist, 'local.txt'), 'unlisted')
  const routes: Record<string, Route> = JSON.parse(await readFile(join(dist, 'routes.json'), 'utf8'))
  assert.deepEqual(await stageRelay(out, dist), catalog)
  assert.deepEqual((await readdir(out)).sort(), ['catalog.json', 'relay.mjs', 'routes.json', 'site'])
  const files = new Set(Object.values(routes).map(r => r.file))
  assert.equal((await readdir(join(out, 'site'))).length, files.size)
  for (const file of ['catalog.json', 'routes.json', ...files]) {
    assert.deepEqual(await readFile(join(out, file)), await readFile(join(dist, file)))
  }
  await assert.rejects(stageRelay(out, dist), /empty directory/)

  async function reject(name: string, match: RegExp) {
    await assert.rejects(verifyRelease(dist), match)
    await assert.rejects(stageRelay(join(root, name), dist), match)
    await assert.rejects(stageDesktop(join(root, 'desktop-' + name), dist), match)
  }
  await writeFile(join(dist, 'catalog.json'), JSON.stringify({ ...catalog, games: [{ ...catalog.games[0], name: 'Old' }] }))
  await reject('stale', /Different catalogs/)
  await writeFile(join(dist, 'catalog.json'), JSON.stringify(catalog))
  const manifest = join(dist, 'routes.json')
  let change = 0
  for (const path of ['/app.js', '/catalog.json', '/revision.json']) {
    const route = routes[path]
    for (const edit of [{ type: 'text/plain' }, { immutable: true }, { hashes: [] }, { gzip: Number(route.gzip) }]) {
      await writeFile(manifest, JSON.stringify({ ...routes, [path]: { ...route, ...edit } }))
      await reject('metadata-' + ++change, /Invalid release route/)
    }
  }
  await writeFile(manifest, JSON.stringify(routes))
  const app = routes['/app.js']
  const script = await readFile(join(dist, app.file))
  assert.ok((app.gzip ? gunzipSync(script) : script).toString('utf8')
    .startsWith('const __GAMELOBBY_REVISION__ = ' + JSON.stringify(catalog.revision) + ';\n'))
  const other = join(root, 'other')
  assert.deepEqual(await stage(other, [game]), catalog)
  await appendFile(join(game.root, 'dist/authority.mjs'), '\n// New authority\n')
  const changed = await stage(other, [game])
  assert.notEqual(changed.revision, catalog.revision)
  const replacement: Route = JSON.parse(await readFile(join(other, 'routes.json'), 'utf8'))['/app.js']
  await copyFile(join(other, replacement.file), join(dist, replacement.file))
  await writeFile(manifest, JSON.stringify({ ...routes, '/app.js': replacement }))
  await reject('mixed', /Different lobby script/)
  const answer: Route = JSON.parse(await readFile(join(other, 'routes.json'), 'utf8'))['/revision.json']
  await copyFile(join(other, answer.file), join(dist, answer.file))
  await writeFile(manifest, JSON.stringify({ ...routes, '/revision.json': answer }))
  await reject('other-revision', /Different revision/)
  await writeFile(manifest, JSON.stringify({ ...routes, '/': { ...routes['/'], file: 'game-0.mjs' } }))
  await reject('private', /Invalid release route/)
  await writeFile(manifest, JSON.stringify(routes))
  const uncompressed = Object.values(routes).find(r => !r.gzip && r.bytes)!
  const path = join(dist, uncompressed.file)
  const data = await readFile(path)
  data[0] ^= 1
  await writeFile(path, data)
  await reject('damaged', /Damaged release file/)
})
