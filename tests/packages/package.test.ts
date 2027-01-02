import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { pathToFileURL } from 'node:url'
import { beginGameBuild } from '../../sdk/build.mjs'
import { packageLimit } from '../../sdk/catalog'
import { serveSite } from '../../server/assets'
import { digest, Site } from '../../scripts/site'
import { packageGame } from '../../scripts/package'
import { fileURL, playURL, type LaunchFiles } from '../../shared/package'
import { definition, makeFixture } from './fixture'

async function setup(t: TestContext) {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'lobby-packaging-'))
  t.after(async () => {
    if (dirname(await realpath(temp)) === parent) await rm(temp, { recursive: true, force: true })
  })
  const { root, id } = await makeFixture(join(temp, 'fixture'))
  const packageIt = async (sdk = false) => {
    const site = new Site(join(temp, 'site'))
    const result = await packageGame(site, root, id, sdk)
    await site.finish()
    return { ...result, site }
  }
  return { dist: join(root, 'dist'), packageIt }
}

test('count the core and maps independently, including template and nested assets', async t => {
  const { dist, packageIt } = await setup(t)
  const size = async (path: string) => (await stat(join(dist, path))).size
  const { game } = await packageIt()
  assert.equal(game.coreBytes, await size('index.html') + await size('core.js') + await size('core/media/fixture.bin'))
  for (const map of game.maps) {
    assert.equal(map.bytes, await size('maps/' + map.id + '.js') + await size('maps/' + map.id + '/fixture.bin'))
  }
  // Reject before reading a large file. Each file alone fits under the cap, the package does not.
  for (const path of ['core/media/fixture.bin', 'maps/relay/fixture.bin']) {
    const bytes = await readFile(join(dist, path))
    await truncate(join(dist, path), packageLimit)
    await assert.rejects(packageIt(), /exceeds 100 MB/)
    await writeFile(join(dist, path), bytes)
  }
})

test('count a file once when the core or several maps use it', async t => {
  const { dist, packageIt } = await setup(t)
  const size = async (path: string) => (await stat(join(dist, path))).size
  const { game: { maps: [relay, double] } } = await packageIt()
  await cp(join(dist, 'core/media/fixture.bin'), join(dist, 'maps/relay/again.bin'))
  for (const id of [relay.id, double.id]) await writeFile(join(dist, 'maps', id, 'terrain.bin'), Buffer.alloc(5000, 'terrain'))
  const { game, files } = await packageIt()
  assert.deepEqual(game.maps.map(({ bytes }) => bytes).slice(0, 2), [relay.bytes + 5000, double.bytes + 5000])
  assert.equal(game.sharedBytes, 5000)
  const unique = [...new Map(Object.values(files).flat()).values()].reduce((sum, bytes) => sum + bytes, 0)
  assert.equal(game.coreBytes + game.maps.reduce((sum, { bytes }) => sum + bytes, 0) - game.sharedBytes!, unique + await size('index.html'))
})

test('different modes on one map share every download and bind to the same SDK receipt', async t => {
  const { dist, packageIt } = await setup(t)
  const root = dirname(dist)
  const path = join(root, 'game.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  const original = await packageIt()
  const map = manifest.maps[0]
  map.modeName = 'Relay'
  map.modes = [{
    id: 'pairs', name: 'Team taps', description: 'Score together.', format: 'Two teams',
    teams: manifest.maps[1].teams, settings: []
  }]
  await writeFile(path, JSON.stringify(manifest))
  const finish = await beginGameBuild(root)
  await finish(dist)
  const updated = await packageIt(true)
  assert.notEqual(updated.revision, original.revision)
  assert.deepEqual(updated.game.maps[0].modes, map.modes)
  assert.deepEqual(updated.files, original.files)
  assert.equal(updated.site.revision(), original.site.revision())
  assert.equal(updated.game.coreBytes, original.game.coreBytes)
  assert.equal(updated.game.maps[0].bytes, original.game.maps[0].bytes)

  map.modes[0].teams = []
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(packageIt(true), /Rebuild signal/)
})

test('loading a folder last requires the current SDK and changes the release, never its size', async t => {
  const { dist, packageIt } = await setup(t)
  const path = join(dirname(dist), 'game.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  const declare = (loadLast: unknown) => writeFile(path, JSON.stringify({ ...manifest, loadLast }))
  const original = await packageIt()
  for (const invalid of ['media', [], ['media', 'media'], ['../media'], ['media/files'],
    [''], Array.from({ length: 17 }, (_, i) => 'part-' + i)]) {
    await declare(invalid)
    await assert.rejects(packageIt(), /game\.json\/loadLast/)
  }
  await declare(['media'])
  await assert.rejects(packageIt(), /Rebuild signal/)
  const finish = await beginGameBuild(dirname(dist))
  await finish(dist)
  const prepared = await packageIt()
  assert.notEqual(prepared.revision, original.revision)
  assert.equal(prepared.game.coreBytes, original.game.coreBytes)
  assert.deepEqual(prepared.game.maps, original.game.maps)
  assert.deepEqual(prepared.core, [original.core[0], { ...original.core[1], later: true }])

  // Only a complete top-level folder matches. A script is never deferred.
  for (const folders of [['med'], ['core'], ['maps'], ['media', 'typo']]) {
    await declare(folders)
    await assert.rejects(packageIt(), { pointer: '/loadLast/' + (folders.length - 1), message: /loadLast.*no files/ })
  }

  // A map can be the only package with assets in a listed folder.
  await mkdir(join(dist, 'maps/relay/sound'))
  await writeFile(join(dist, 'maps/relay/sound/test.bin'), 'tone')
  await declare(['sound'])
  await (await beginGameBuild(dirname(dist)))(dist)
  const mapOnly = await packageIt()
  assert.deepEqual(mapOnly.core, original.core)
  assert.equal(mapOnly.game.maps[0].bytes, original.game.maps[0].bytes + 4)
  assert.deepEqual(mapOnly.game.maps[1], original.game.maps[1])
})

test('browser entries must parse as classic scripts without executing either one', async t => {
  const { dist, packageIt } = await setup(t)
  const core = join(dist, 'core.js')
  const map = join(dist, 'maps/relay.js')
  await writeFile(core, 'throw new Error("never execute a package")')
  await writeFile(map, 'throw new Error("never execute a map")')
  await packageIt()
  await writeFile(map, 'export const start = () => {}')
  await assert.rejects(packageIt(), /classic script.*relay\.js/)
  await writeFile(map, 'start()')
  await writeFile(core, 'const session = await connect()')
  await assert.rejects(packageIt(), /classic script.*core\.js/)
})

test('revisions include sidecars and private authority code, and repeat builds agree', async t => {
  const { dist, packageIt } = await setup(t)
  const first = await packageIt()
  assert.equal((await packageIt()).revision, first.revision)
  await writeFile(join(dist, 'maps/double/fixture.bin'), 'other data')
  const second = await packageIt()
  assert.notEqual(second.revision, first.revision)
  await writeFile(join(dist, 'authority.mjs'), 'export function createAuthority() {}')
  assert.notEqual((await packageIt()).revision, second.revision)
})

test('a change in game.json cannot silently rename a team from under a compiled game', async t => {
  const { dist, packageIt } = await setup(t)
  const root = dirname(dist)
  const path = join(root, 'game.json')
  const game = JSON.parse(await readFile(path, 'utf8'))
  const finish = await beginGameBuild(root)
  await finish(dist)
  const original = await packageIt(true)

  await writeFile(path, JSON.stringify(game, null, 2).replaceAll('\n', '\r\n'))
  assert.equal((await packageIt(true)).revision, original.revision)

  const team = game.maps.find((map: { teams: unknown[] }) => map.teams.length).teams[0]
  team.name = 'Gold'
  await writeFile(path, JSON.stringify(game))
  await assert.rejects(finish(dist), /game\.json changed during the build/)
  await assert.rejects(packageIt(true), /Rebuild signal.*game\.json/)
  await assert.rejects(packageIt(), /Rebuild signal.*game\.json/)

  await (await beginGameBuild(root))(dist)
  const updated = await packageIt(true)
  assert.notEqual(updated.revision, original.revision)
  assert.ok(updated.game.maps.some(map => map.teams.some(team => team.name === 'Gold')))
})

test('a bundled game must match the SDK and the actual scripts used for its release', async t => {
  const { dist, packageIt } = await setup(t)
  const receipt = join(dist, 'gamelobby.json')
  const original = await packageIt()
  await assert.rejects(packageIt(true), /Rebuild signal/)
  const finish = await beginGameBuild(dirname(dist))
  await finish(dist)
  const first = await readFile(receipt, 'utf8')
  assert.equal((await packageIt(true)).revision, original.revision, 'the receipt stays out of player downloads')

  // Use a second installation. A path, an unrelated file and another OS's
  // line endings cannot change the identity of the bundled SDK.
  const sdk = join(dirname(dist), 'other-sdk')
  await cp(new URL('../../sdk', import.meta.url), sdk, { recursive: true })
  await writeFile(join(sdk, 'README.md'), 'Different documentation')
  const connect = join(sdk, 'connect.ts')
  await writeFile(connect, (await readFile(connect, 'utf8')).replace(/\r?\n/g, '\r\n'))
  const other: typeof import('../../sdk/build.mjs') = await import(pathToFileURL(join(sdk, 'build.mjs')).href)
  const again = await other.beginGameBuild(dirname(dist))
  await again(dist)
  assert.equal(await readFile(receipt, 'utf8'), first)
  await appendFile(connect, '\nexport const newer = true\n')
  await assert.rejects(again(dist), /changed during the build/)
  await (await other.beginGameBuild(dirname(dist)))(dist)
  await assert.rejects(packageIt(true), /Rebuild signal/)
  await finish(dist)
  for (const entry of ['core.js', 'maps/double.js', 'authority.mjs']) {
    const path = join(dist, entry)
    const bytes = await readFile(path)
    await appendFile(path, '\n// changed\n')
    await assert.rejects(packageIt(true), /Rebuild signal/)
    await writeFile(path, bytes)
  }
  await writeFile(receipt, '{')
  await assert.rejects(packageIt(), /Rebuild signal/)
})

test('validate standalone host modules without executing them, and keep preview images small', async t => {
  const { dist, packageIt } = await setup(t)
  const module = join(dist, 'authority.mjs')
  await writeFile(module, 'export const other = 1')
  await assert.rejects(packageIt(), /must export createAuthority/)
  await writeFile(module, "export { createAuthority } from './missing.js'")
  await assert.rejects(packageIt(), /Could not resolve/)
  await writeFile(module, "throw new Error('executed'); export function createAuthority() {}")
  await packageIt()
  await truncate(join(dist, 'art/cover.png'), 2_000_001)
  await assert.rejects(packageIt(), /artwork exceeds/)
})

test('pictures in a guide are served like the other artwork', async t => {
  const { dist, packageIt } = await setup(t)
  const entries = [{ name: 'Tap', text: 'One point.', image: 'tap.png' }, { name: 'Wait', text: 'Nothing.' }]
  const source = definition()
  source.guide = [{ title: 'Goal', text: 'Tap.' }, { title: 'Ways', entries }]
  source.maps[0].guide = [{ title: 'Here', entries }]
  await writeFile(join(dirname(dist), 'game.json'), JSON.stringify(source))
  await assert.rejects(packageIt(), /tap\.png/)
  await cp(join(dist, 'art/cover.png'), join(dist, 'art/tap.png'))
  const { game } = await packageIt()
  const shown = [{ ...entries[0], image: game.image }, entries[1]]
  assert.deepEqual(game.guide, [source.guide[0], { title: 'Ways', entries: shown }])
  assert.deepEqual(game.maps[0].guide, [{ title: 'Here', entries: shown }])
  assert.equal(game.maps[1].guide, undefined)
})

test('the same files make the same release, however long each picture takes', async t => {
  const { dist, packageIt } = await setup(t)
  const source = definition()
  const pixel = await readFile(join(dist, 'art/cover.png'))
  const names = Array.from({ length: 12 }, (_, n) => `tip-${n}.png`)
  for (const [n, name] of names.entries()) await writeFile(join(dist, 'art', name), Buffer.concat([pixel, Buffer.alloc((12 - n) * 50_000, n)]))
  source.guide = [{ title: 'Tips', entries: names.map(image => ({ name: image, text: 'A tip.', image })) }]
  await writeFile(join(dirname(dist), 'game.json'), JSON.stringify(source))
  const releases = new Set<string>()
  for (let build = 0; build < 4; build++) releases.add((await packageIt()).site.revision())
  assert.equal(releases.size, 1)
})

test('the game document can run only the loader, core and selected map', async t => {
  const { dist, packageIt } = await setup(t)
  await writeFile(join(dist, 'index.html'), '<script src="/other.js"></script><!--gamelobby-->')
  await assert.rejects(packageIt(), /template/)
  await writeFile(join(dist, 'index.html'), '<!--gamelobby--><!--gamelobby-->')
  await assert.rejects(packageIt(), /template/)
})

test('the HTTP host serves only registered files and preserves their bytes under compression', async t => {
  const { packageIt } = await setup(t)
  const { site, core, files: groups } = await packageIt()
  await site.write('/cores.json', 'application/json', JSON.stringify({ signal: core }))
  await site.write('/files.json', 'application/json', JSON.stringify({ signal: groups }))
  await site.finish()
  const server = createServer(await serveSite(pathToFileURL(site.out + sep), ['friends.test']))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  for (const path of ['/authority.mjs', '/game-0.mjs', '/worker.mjs', '/server.mjs', '/routes.json',
    '/.env', '/play/signal/other/', '/play/signal/relay/authority.mjs']) {
    assert.equal((await fetch(base + path)).status, 404, path)
  }
  const route = base + playURL('signal', 'relay')
  const status = (host: string) => new Promise<number | undefined>((resolve, reject) => {
    get(route, { headers: { Host: host } }, res => { res.resume(); resolve(res.statusCode) })
      .once('error', reject)
  })
  assert.equal(await status('friends.test:4200'), 200)
  assert.equal(await status('other.test:4200'), 421)
  const shell = await fetch(route)
  const policy = shell.headers.get('content-security-policy')!
  assert.match(policy, /sandbox allow-scripts allow-pointer-lock/)
  assert.doesNotMatch(policy, /allow-same-origin|script-src[^;]*'unsafe-inline'/)
  assert.equal(shell.headers.get('cache-control'), 'no-store')
  const index = digest(await (await fetch(base + '/files.json')).text())
  const cores = await fetch(base + '/cores.json')
  const descriptor = await fetch(route + 'package.json')
  assert.equal(cores.headers.get('GameLobby-Files'), index)
  assert.equal(descriptor.headers.get('GameLobby-Files'), index)
  const files: LaunchFiles = await descriptor.json()
  assert.deepEqual(await cores.json(), { signal: files.core })
  for (const entry of [files.core[0], files.map[0]]) {
    assert.ok(policy.includes("'sha384-" + entry.digest + "'"))
  }
  const asset = base + fileURL(files.core[0].digest)
  for (const accept of ['gzip', 'gzip;q=0', 'identity']) {
    const response = await fetch(asset, { headers: { 'accept-encoding': accept } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), accept === 'gzip' ? 'gzip' : null)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.match(response.headers.get('cache-control')!, /immutable/)
    assert.equal(digest(new Uint8Array(await response.arrayBuffer())), files.core[0].digest)
  }
  assert.equal((await fetch(asset, { method: 'PUT' })).status, 404)
  const head = await fetch(asset, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } })
  assert.equal(head.status, 200)
  assert.equal(Number(head.headers.get('content-length')), files.core[0].bytes)
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  // Only game files stored in their original representation can resume at
  // an offset counted by the browser after content decoding.
  const media = base + fileURL(files.core[1].digest)
  const getRange = (range: string, extra = {}) => fetch(media, { headers: { range, ...extra } })
  const full = await fetch(media)
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(await full.text(), 'signal core')
  for (const [range, slice, expected] of [
    ['bytes=7-', '7-10', 'core'], ['bytes=0-5', '0-5', 'signal'],
    ['bytes=-3', '8-10', 'ore'], ['bytes=10-33', '10-10', 'e']
  ]) {
    const partial = await getRange(range)
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), 'bytes ' + slice + '/11')
    assert.equal(Number(partial.headers.get('content-length')), expected.length)
    assert.equal(await partial.text(), expected)
  }
  const outside = await getRange('bytes=11-')
  assert.equal(outside.status, 416)
  assert.equal(outside.headers.get('content-range'), 'bytes */11')
  assert.equal(await outside.text(), '')
  for (const fallback of [
    await getRange('bytes=1-2,4-6'), await getRange('bytes=1-', { 'if-range': '"old"' }),
    await getRange('bytes=8-5'), await getRange('other=1-')
  ]) {
    assert.equal(fallback.status, 200)
    assert.equal(await fallback.text(), 'signal core')
  }
  const compressed = await fetch(asset, { headers: { range: 'bytes=1-' } })
  assert.equal(compressed.status, 200)
  assert.equal(compressed.headers.get('accept-ranges'), null)
  assert.equal(digest(new Uint8Array(await compressed.arrayBuffer())), files.core[0].digest)
})
