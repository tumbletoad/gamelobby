import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { beginGameBuild } from '../../sdk/build.mjs'
import { definition, makeFixture } from './fixture'

async function gameFolder(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'friend game-'))
  t.after(async () => {
    if (await realpath(root) === root) await rm(root, { recursive: true, force: true })
  })
  const check = (...args: string[]) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'scripts/check-game.mjs', root, ...args], { windowsHide: true })
  return { root, check }
}

test('a creator can check just a manifest before writing the game', async t => {
  const { root, check } = await gameFolder(t)
  const path = join(root, 'game.json')
  const manifest = definition()
  await writeFile(path, JSON.stringify(manifest))
  assert.deepEqual(JSON.parse((await check('--manifest', '--json')).stdout), {
    id: 'signal', protocolVersion: 2, version: manifest.version, maps: ['relay', 'double']
  })
  assert.deepEqual(await readdir(root), ['game.json'])
  manifest.maps[1].id = manifest.maps[0].id
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(check('--manifest'), /Duplicate map/)
})

test('a failed machine-readable check names the field and still exits unsuccessfully', async t => {
  const { root, check } = await gameFolder(t)
  const manifest = definition()
  const setting = manifest.maps[0].settings[0]
  assert.equal(setting.kind, 'number')
  setting.step = 0
  await writeFile(join(root, 'game.json'), JSON.stringify(manifest))
  await assert.rejects(check('--manifest', '--json'), (failure: unknown) => {
    assert.ok(failure instanceof Error && 'code' in failure && failure.code === 1)
    assert.ok('stdout' in failure && typeof failure.stdout === 'string')
    const report = JSON.parse(failure.stdout)
    assert.equal(report.pointer, '/maps/0/settings/0/step')
    assert.match(report.error, /step must be > 0/)
    assert.ok('stderr' in failure && failure.stderr === report.error + '\n')
    return true
  })
  await assert.rejects(check('--json', '--sdk', '--manifest'), (failure: unknown) => {
    assert.ok(failure instanceof Error && 'stdout' in failure && typeof failure.stdout === 'string')
    assert.match(JSON.parse(failure.stdout).error, /check:game/)
    return true
  })
})

test('the creator report counts the same bytes across a map change without running the host module', async t => {
  const { root, check } = await gameFolder(t)
  await makeFixture(root)
  const finish = await beginGameBuild(root)
  const dist = join(root, 'dist')
  const relay = join(dist, 'maps/relay')
  const double = join(dist, 'maps/double')
  await writeFile(join(dist, 'authority.mjs'), 'throw Error("unexpected import"); export function createAuthority() {}')
  const shared = 'backdrop'.repeat(8192)
  await writeFile(join(relay, 'wall.txt'), shared)
  await copyFile(join(relay, 'wall.txt'), join(double, 'backdrop.txt'))
  await copyFile(join(dist, 'core/media/fixture.bin'), join(double, 'copy.bin'))
  // The browser keeps one of these, and the limit counts both.
  await copyFile(join(dist, 'core/media/fixture.bin'), join(dist, 'core/media/copy.bin'))
  await assert.rejects(check('--sdk'), /Rebuild signal/)
  await finish(dist)
  const report = JSON.parse((await check('--sdk', '--from', 'relay', '--json')).stdout)
  const first = report.maps[0], second = report.maps[1]
  assert.equal(first.id, 'relay')
  assert.equal(first.additionalBytes, 0)
  assert.ok(first.documentBytes > 0)
  assert.equal(second.id, 'double')
  const mapOnly = (await readFile(join(dist, 'maps/double.js'))).length + 'double data'.length
  assert.equal(second.mapBytes, mapOnly + shared.length + 'signal core'.length)
  assert.equal(second.additionalBytes, mapOnly)
  const script = await readFile(join(dist, 'core.js'))
  assert.equal(report.coreBytes, script.length + 2 * 'signal core'.length + (await readFile(join(dist, 'index.html'))).length)
  assert.equal(second.firstBytes, gzipSync(script).length + 'signal core'.length + gzipSync(shared).length + mapOnly)
  assert.equal(report.packageLimit, 100_000_000)
  await assert.rejects(check('--from', 'unknown'), /Unknown starting map/)
})

test('unlisted folders and map scripts get a specific diagnostic', async t => {
  const { root, check } = await gameFolder(t)
  await makeFixture(root)
  const dir = join(root, 'dist')
  const plain = JSON.parse((await check('--json')).stdout)
  assert.deepEqual(plain.warnings, [])
  await rename(join(dir, 'core'), join(dir, 'cores'))
  await rename(join(dir, 'maps/relay'), join(dir, 'maps/realy'))
  const report = await check()
  assert.match(report.stderr, /cores/)
  assert.match(report.stderr, /maps\/realy/)
  const json = JSON.parse((await check('--json')).stdout)
  assert.equal(json.warnings.length, 2)
  assert.ok(json.warnings.some((w: string) => w.includes('maps/realy/')))
  await copyFile(join(dir, 'maps/relay.js'), join(dir, 'maps/stale.js'))
  await (await beginGameBuild(root))(dir)
  await assert.rejects(check('--sdk'), /maps\/stale\.js/)
})
