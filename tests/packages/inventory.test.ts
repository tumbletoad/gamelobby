import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { digest } from '../../scripts/site'
import { fileURL, type PackageGroups } from '../../shared/package'
import { installs, legacyMaps, summarize, validLibrary } from '../../web/package-index'
import { clearPackageCache, download, packageInventory, packageStorage, removePackage, saveCore } from '../../web/packages'
import { beginWrite, remember, saved } from '../../web/storage'

const signal = new AbortController().signal
const river = { gameId: 'sample', mapId: 'river' }
const resource = (data: string, path = '') => ({ path, bytes: data.length, digest: digest(data) })

test('one file too large for the memory fallback leaves previous downloads available', async t => {
  t.after(clearPackageCache)
  const write = await beginWrite('sample')
  const small = resource('art')
  const bytes = new TextEncoder().encode('art').buffer
  await remember(small, bytes, write)
  // The fallback only inspects the length. Avoid allocating hundreds of MB.
  const big = { ...resource('mesh'), bytes: 300_000_000 }
  await remember(big, Object.defineProperty(new ArrayBuffer(0), 'byteLength', { value: big.bytes }), write)
  assert.equal(await saved(small), bytes)
  assert.equal(await saved(big), undefined)
})

test('the inventory accepts large groups, counts aliases once and rejects inexact sizes', () => {
  const big = digest('mesh'), other = digest('height')
  const groups: PackageGroups = { '': [[big, 3_000_000_000]], river: [[big, 3_000_000_000], [other, 2_500_000_000]] }
  assert.ok(validLibrary({ sample: groups }))
  const library = { sample: { groups } }
  assert.deepEqual(installs(library), library)
  groups.river[0][1]--
  assert.ok(!validLibrary({ sample: groups }), 'one digest cannot have two sizes')
  groups.river = [[other, Number.MAX_SAFE_INTEGER]]
  assert.ok(!validLibrary({ sample: groups }), 'the sum of distinct files must stay exact')
  assert.deepEqual(installs(library), {})
})

function fixture(t: TestContext) {
  t.after(clearPackageCache)
  const core = [resource('core'), resource('art', 'hat'), resource('art', 'cap')]
  const map = [resource('map'), resource('art', 'hat'), resource('water', 'stream'), resource('', 'empty')]
  const requests: string[] = []
  const bodies = new Map(['core', 'art', 'map', 'water', 'bank', 'second'].map(data => [fileURL(digest(data)), data]))
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    requests.push(path)
    if (path === '/cores.json') return Response.json({ sample: core, other: [resource('second')] })
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    if (path === '/play/sample/bank/package.json') return Response.json({ core, map: [resource('bank'), map[2]] })
    if (path === '/play/other/river/package.json') return Response.json({ core: [resource('second')], map })
    const body = bodies.get(path)
    return new Response(body, { status: body ? 200 : 404 })
  })
  return { requests, bodies, map }
}

test('inventory and removal share bytes across maps and games without reading a descriptor', async t => {
  const { requests } = fixture(t)
  await saveCore('sample', signal, undefined, 'river')
  await saveCore('sample', signal, undefined, 'bank')
  await saveCore('other', signal, undefined, 'river')
  assert.equal((await packageStorage()).bytes, 25)
  requests.length = 0
  const sample = { bytes: 19, coreBytes: 7, core: true, maps: ['river', 'bank'], mapBytes: { river: 11, bank: 9 } }
  const other = { bytes: 17, coreBytes: 6, core: true, maps: ['river'], mapBytes: { river: 11 } }
  assert.deepEqual(await packageInventory(), { sample, other })
  await removePackage('sample', 'river')
  await removePackage('sample', 'river')
  await removePackage('unknown')
  assert.deepEqual(await packageInventory(), {
    sample: { bytes: 16, coreBytes: 7, core: true, maps: ['bank'], mapBytes: { bank: 9 } }, other
  })
  await removePackage('other')
  assert.deepEqual(requests, [])
  assert.equal((await packageStorage()).bytes, 16)
  assert.equal((await packageStorage(river)).remaining, 3)
  await removePackage('sample', 'bank')
  assert.deepEqual(await packageInventory(), { sample: { bytes: 7, coreBytes: 7, core: true, maps: [], mapBytes: {} } })
  await removePackage('sample')
  assert.deepEqual(await packageInventory(), {})
  assert.equal((await packageStorage()).bytes, 0)
})

test('offline replacements count retained cores and maps but require the current files to launch', () => {
  const files = (...names: string[]) => names.map(name => [digest(name), name.length] as [string, number])
  const disk = { sample: { groups: {
    '': files('old', 'art'), river: files('water', 'art'), bank: files('bank')
  } } }
  const memory = { sample: { groups: {
    '': files('new', 'art'), river: files('wave', 'art')
  } } }
  const held = new Map(files('old', 'art', 'water', 'bank', 'wave'))
  const read = () => summarize(disk, memory, held, true).sample
  assert.deepEqual(read(), { bytes: 19, coreBytes: 6, core: false, mapBytes: { river: 12, bank: 4 }, maps: [] })
  held.set(digest('new'), 3)
  assert.deepEqual(read(), { bytes: 22, coreBytes: 9, core: true, mapBytes: { river: 12, bank: 4 }, maps: ['river'] })
  held.delete(digest('wave'))
  assert.deepEqual(read(), { bytes: 18, coreBytes: 9, core: true, mapBytes: { river: 8, bank: 4 }, maps: [] })
  const sameRelease = { sample: { groups: { '': disk.sample.groups[''], river: disk.sample.groups.river } } }
  assert.deepEqual(summarize(disk, sameRelease, held, false).sample, {
    bytes: 15, coreBytes: 6, core: true, mapBytes: { river: 8, bank: 4 }, maps: ['river', 'bank']
  })
})

test('legacy inference omits redundant partial rows without orphaning an ambiguous file', () => {
  const shared = digest('shared')
  const groups: PackageGroups = {
    '': [[digest('core'), 4]],
    river: [[digest('river'), 5], [shared, 6]],
    bank: [[digest('bank'), 4], [shared, 6]]
  }
  const held = new Map([[shared, 6]])
  assert.ok(legacyMaps(groups, held).size, 'keep ownership when the shared file is all that remains')
  held.set(digest('river'), 5)
  assert.deepEqual([...legacyMaps(groups, held)], ['river'])
})

test('memory-only updates and rollbacks keep shared bytes until the last owner leaves', async t => {
  const { map } = fixture(t)
  await saveCore('other', signal, undefined, 'river')
  const original = map[0]
  for (const version of [original, resource('bank'), original]) {
    map[0] = version
    await saveCore('sample', signal, undefined, 'river')
    assert.deepEqual((await packageInventory()).sample.maps, ['river'])
    assert.equal((await packageStorage(river)).remaining, 0)
    assert.equal((await packageStorage()).bytes, version === original ? 21 : 25)
  }
  await removePackage('sample')
  assert.equal((await packageStorage()).bytes, 17)
  await removePackage('other')
  assert.equal((await packageStorage()).bytes, 0)
})

test('incomplete saves count only held bytes and a launch leaves no play time', async t => {
  const { bodies, map } = fixture(t)
  await saveCore('sample', signal)
  bodies.delete(fileURL(digest('water')))
  await assert.rejects(saveCore('sample', signal, undefined, 'river'))
  const partial = (await packageInventory()).sample
  assert.deepEqual(partial.maps, [])
  assert.equal(partial.bytes, (await packageStorage()).bytes)
  assert.equal(Object.hasOwn(partial, 'used'), false)
  bodies.set(fileURL(digest('water')), 'water')
  await download(river, signal)
  const ready = (await packageInventory()).sample
  assert.equal(Object.hasOwn(ready, 'used'), false)
  assert.deepEqual(ready.maps, ['river'])
  map.push(resource('missing', 'new'))
  await assert.rejects(saveCore('sample', signal, undefined, 'river'))
  assert.deepEqual((await packageInventory()).sample.maps, [])
  await clearPackageCache()
  assert.deepEqual(await packageInventory(), {})
})

test('removal stops the save but lets the launch finish without restoring its files', async t => {
  t.after(clearPackageCache)
  for (const clear of [false, true]) {
    let release!: () => void, begin!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { begin = resolve })
    const mock = t.mock.method(globalThis, 'fetch', async (path: string) => {
      if (path === '/play/sample/river/package.json') {
        if (clear) { begin(); await gate }
        return Response.json({ core: [resource('core')], map: [resource('map')] })
      }
      if (path === fileURL(digest('core'))) return new Response('core')
      begin()
      await gate
      return new Response('map')
    })
    const pending = Promise.allSettled([saveCore('sample', signal, undefined, 'river'), download(river, signal)])
    await started
    if (clear) await clearPackageCache()
    else await removePackage('sample', 'river')
    release()
    const [save, launch] = await pending
    assert.equal(save.status, 'rejected')
    assert.equal(save.reason.name, 'AbortError')
    assert.equal(launch.status, 'fulfilled')
    assert.deepEqual(launch.value.scripts, ['core', 'map'])
    const held = await packageInventory()
    assert.deepEqual(held.sample?.maps ?? [], [])
    assert.equal((await packageStorage()).bytes, held.sample?.coreBytes ?? 0)
    if (clear) assert.deepEqual(held, {})
    mock.mock.restore()
  }
})
