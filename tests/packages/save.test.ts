import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import { clearPackageCache, download, packageStorage, saveCore } from '../../web/packages'

function resource(path: string, value: string) {
  return { path, digest: digest(value), bytes: Buffer.byteLength(value) }
}

// No IndexedDB in this process. The in-memory fallback must work even when the
// browser will not retain a single file across visits.
test('a saved core never requests a map, and a new version cannot inherit its status', async t => {
  const script = resource('', 'core')
  const shared = resource('sprite', 'wash')
  const map = resource('', 'map')
  const visited: string[] = []
  const core = [script, shared]
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/sample/river/package.json') return Response.json({ core, map: [map] })
    visited.push(path)
    for (const data of ['core', 'wash', 'map']) if (fileURL(digest(data)) === path) return new Response(data)
    throw Error('Unexpected request')
  })

  const progress: number[] = []
  const signal = new AbortController().signal
  await saveCore('sample', signal, p => progress.push(p))
  assert.equal(progress.at(-1), 1)
  assert.deepEqual(visited.splice(0).sort(), core.map(f => fileURL(f.digest)).sort())
  assert.deepEqual(await packageStorage(), { bytes: 8, persistent: false, cores: ['sample'] })
  const { scripts } = await download('/play/sample/river/', signal)
  assert.deepEqual(scripts, ['core', 'map'])
  assert.deepEqual(visited.splice(0), [fileURL(map.digest)])
  core[0] = resource('', 'next')
  assert.deepEqual((await packageStorage()).cores, [])
  await clearPackageCache()
  assert.equal((await packageStorage()).bytes, 0)
})

test('a missing index does not turn a completed download into an empty inventory', async t => {
  const core = [resource('', 'core')]
  let index = () => Response.json({ sample: core })
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/cores.json') return index()
    if (path === fileURL(core[0].digest)) return new Response('core')
    throw Error('Unexpected request')
  })
  await saveCore('sample', new AbortController().signal)
  for (index of [
    () => { throw Error('Offline') },
    () => new Response(null, { status: 503 }),
    () => new Response('{'),
    () => Response.json([]),
    () => Response.json({ sample: [] })
  ]) {
    assert.deepEqual(await packageStorage(), { bytes: 4, persistent: false, cores: null })
  }
  index = () => Response.json({ sample: core })
  assert.deepEqual((await packageStorage()).cores, ['sample'])
  await clearPackageCache()
  assert.deepEqual((await packageStorage()).cores, [])
})

test('a stream drop reloads just that asset and counts its progress once', async t => {
  const core = resource('', 'core')
  const map = resource('', 'game')
  let coreGets = 0, mapGets = 0
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core: [core], map: [map] })
    if (path === fileURL(core.digest)) {
      coreGets++
      return new Response('core')
    }
    if (path === fileURL(map.digest)) {
      if (++mapGets === 1) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('ga')) },
        pull(controller) { controller.error(new TypeError('Connection dropped')) }
      }))
      return new Response('game')
    }
    throw Error('Unexpected request')
  })

  const progress: number[] = []
  const { scripts } = await download('/play/sample/river/', new AbortController().signal, p => progress.push(p))
  assert.deepEqual(scripts, ['core', 'game'])
  assert.equal(coreGets, 1)
  assert.equal(mapGets, 2)
  assert.deepEqual(progress.slice(-2), [0.75, 1])
})

test('a dropped request gets only one retry and cancelling the party aborts the wait', async t => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    throw new TypeError('Connection dropped')
  })
  await assert.rejects(download('/play/sample/river/', new AbortController().signal), /Connection dropped/)
  assert.equal(requests, 2)
  const control = new AbortController()
  const stopped = assert.rejects(download('/play/sample/river/', control.signal), { name: 'AbortError' })
  setImmediate(() => control.abort())
  await stopped
  assert.equal(requests, 3)
})

test('cancellation and a launch each stop a pending save, and errors can be retried', async t => {
  const core = [resource('', 'core')]
  const map = [resource('', 'map')]
  t.after(clearPackageCache)
  let mode = 'wait'
  let waiting: () => void
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    if (path === fileURL(map[0].digest)) return new Response('map')
    if (mode === 'wait') return new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      waiting()
    })
    return new Response(mode === 'fail' ? 'bad!' : 'core')
  })

  for (const action of ['cancel', 'launch']) {
    const control = new AbortController()
    const started = new Promise<void>(resolve => { waiting = resolve })
    const cancelled = assert.rejects(saveCore('sample', control.signal), { name: 'AbortError' })
    await started
    if (action === 'cancel') {
      control.abort()
      await cancelled
      mode = 'fail'
      await assert.rejects(saveCore('sample', new AbortController().signal), /verification/)
      assert.equal((await packageStorage()).bytes, 0)
      mode = 'wait'
    } else {
      mode = 'success'
      await download('/play/sample/river/', control.signal)
      await cancelled
      assert.deepEqual((await packageStorage()).cores, ['sample'])
    }
  }
})
