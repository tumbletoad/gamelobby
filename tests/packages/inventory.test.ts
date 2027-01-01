import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import { clearPackageCache, download, packageInventory, packageStorage, removePackage, saveCore } from '../../web/packages'

const signal = new AbortController().signal
const river = { gameId: 'sample', mapId: 'river' }
const resource = (data: string, path = '') => ({ path, bytes: data.length, digest: digest(data) })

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
  const sample = { bytes: 19, coreBytes: 7, maps: ['river', 'bank'], mapBytes: { river: 11, bank: 9 } }
  const other = { bytes: 17, coreBytes: 6, maps: ['river'], mapBytes: { river: 11 } }
  assert.deepEqual(await packageInventory(), { sample, other })
  await removePackage('sample', 'river')
  await removePackage('sample', 'river')
  await removePackage('unknown')
  assert.deepEqual(await packageInventory(), {
    sample: { bytes: 16, coreBytes: 7, maps: ['bank'], mapBytes: { bank: 9 } }, other
  })
  await removePackage('other')
  assert.deepEqual(requests, [])
  assert.equal((await packageStorage()).bytes, 16)
  assert.equal((await packageStorage(river)).remaining, 3)
  await removePackage('sample', 'bank')
  assert.deepEqual(await packageInventory(), { sample: { bytes: 7, coreBytes: 7, maps: [], mapBytes: {} } })
  await removePackage('sample')
  assert.deepEqual(await packageInventory(), {})
  assert.equal((await packageStorage()).bytes, 0)
})

test('incomplete saves count only held bytes and a successful launch records last use', async t => {
  const { bodies, map } = fixture(t)
  await saveCore('sample', signal)
  bodies.delete(fileURL(digest('water')))
  await assert.rejects(saveCore('sample', signal, undefined, 'river'))
  const partial = (await packageInventory()).sample
  assert.deepEqual(partial.maps, [])
  assert.equal(partial.bytes, (await packageStorage()).bytes)
  assert.equal(partial.used, undefined)
  bodies.set(fileURL(digest('water')), 'water')
  const start = Date.now()
  await download(river, signal)
  const { used, maps } = (await packageInventory()).sample
  assert.ok(used && used >= start && used <= Date.now())
  assert.deepEqual(maps, ['river'])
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
