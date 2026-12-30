import assert from 'node:assert/strict'
import { appendFile, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { exportSite } from '../../scripts/relay'
import { stage } from '../../scripts/stage'
import type { Route } from '../../server/assets'
import { makeFixture } from './fixture'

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
  assert.deepEqual(await exportSite(out, dist), catalog)
  assert.deepEqual((await readdir(out)).sort(), ['catalog.json', 'routes.json', 'site'])
  const files = new Set(Object.values(routes).map(r => r.file))
  assert.equal((await readdir(join(out, 'site'))).length, files.size)
  for (const file of ['catalog.json', 'routes.json', ...files]) {
    assert.deepEqual(await readFile(join(out, file)), await readFile(join(dist, file)))
  }
  await assert.rejects(exportSite(out, dist), /empty directory/)

  async function reject(name: string, match: RegExp) {
    await assert.rejects(exportSite(join(root, name), dist), match)
  }
  await writeFile(join(dist, 'catalog.json'), JSON.stringify({ ...catalog, games: [] }))
  await reject('stale', /Different catalogs/)
  await writeFile(join(dist, 'catalog.json'), JSON.stringify(catalog))
  const manifest = join(dist, 'routes.json')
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
