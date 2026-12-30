import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import { clearPackageCache, download, packageStorage, saveCore } from '../../web/packages'

const river = { gameId: 'sample', mapId: 'river' }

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
  const { scripts } = await download(river, signal)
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
  const { scripts } = await download(river, new AbortController().signal, p => progress.push(p))
  assert.deepEqual(scripts, ['core', 'game'])
  assert.equal(coreGets, 1)
  assert.equal(mapGets, 2)
  assert.deepEqual(progress.slice(-2), [0.75, 1])
})

test('resume an interrupted file, accept a full fallback and reject misplaced or corrupt bytes', async t => {
  const core = resource('', 'core')
  const map = resource('', 'game')
  const cases = ['resume', 'fallback', 'offset', 'corrupt', 'compressed', 'truncated', 'twice']
  const failures = new Map([['offset', /range/i], ['corrupt', /verification/], ['twice', /incomplete/i]])
  const visits = new Map<string, number>()
  const progress: number[] = []
  let mode = ''
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core: [core], map: [map] })
    if (path === fileURL(core.digest)) return new Response('core')
    assert.equal(path, fileURL(map.digest))
    const count = (visits.get(mode) ?? 0) + 1
    visits.set(mode, count)
    const range = new Headers(options.headers).get('range')
    const gzip = ['compressed', 'truncated', 'twice'].includes(mode)
    if (count === 1) {
      assert.equal(range, null)
      const headers = new Headers({ 'accept-ranges': 'bytes' })
      if (gzip) headers.set('content-encoding', 'gzip')
      if (mode === 'truncated' || mode === 'twice') return new Response('ga', { headers })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('ga')) },
        pull(controller) { controller.error(new TypeError('Connection dropped')) }
      }), { headers })
    }
    assert.equal(range, gzip ? null : 'bytes=2-')
    if (mode === 'twice') return new Response('ga')
    if (mode === 'fallback' || gzip) return new Response('game')
    return new Response(mode === 'corrupt' ? 'xx' : 'me', {
      status: 206, headers: { 'content-range': mode === 'offset' ? 'bytes 1-2/4' : 'bytes 2-3/4' }
    })
  })
  for (mode of cases) {
    await clearPackageCache()
    progress.length = 0
    const done = download(river, new AbortController().signal, value => progress.push(value))
    const expected = failures.get(mode)
    if (expected) {
      await assert.rejects(done, expected)
      assert.equal((await packageStorage()).bytes, 4)
      assert.ok(!progress.includes(1))
    } else {
      assert.deepEqual((await done).scripts, ['core', 'game'])
      assert.deepEqual(progress.slice(-2), [0.75, 1])
    }
    assert.equal(visits.get(mode), 2)
  }
})

test('a dropped request gets only one retry and cancelling the party aborts the wait', async t => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    throw new TypeError('Connection dropped')
  })
  await assert.rejects(download(river, new AbortController().signal), /Connection dropped/)
  assert.equal(requests, 2)
  const control = new AbortController()
  const stopped = assert.rejects(download(river, control.signal), { name: 'AbortError' })
  setImmediate(() => control.abort())
  await stopped
  assert.equal(requests, 3)
})

test('cancellation and another game each stop a pending save, and errors can be retried', async t => {
  const core = [resource('', 'core')]
  const map = [resource('', 'map')]
  t.after(clearPackageCache)
  let mode = 'wait'
  let waiting: () => void
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/other/river/package.json') return Response.json({ core, map })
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
      await download({ ...river, gameId: 'other' }, control.signal)
      await cancelled
      assert.deepEqual((await packageStorage()).cores, ['sample'])
    }
  }
})

test('launch shares an in-flight core, including its progress, with either side free to cancel', async t => {
  const core = resource('', 'core')
  const map = resource('', 'game')
  t.after(clearPackageCache)
  let coreGets = 0, mapGets = 0
  let body: ReadableStreamDefaultController<Uint8Array>
  let responseSignal: AbortSignal
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/cores.json') return Response.json({ sample: [core] })
    if (path === '/play/sample/river/package.json') return Response.json({ core: [core], map: [map] })
    if (path === fileURL(core.digest)) {
      coreGets++
      responseSignal = init.signal!
      return new Response(new ReadableStream({
        start(source) {
          body = source
          source.enqueue(new TextEncoder().encode('co'))
          init.signal!.addEventListener('abort', () => source.error(init.signal!.reason))
        }
      }))
    }
    if (path === fileURL(map.digest)) {
      mapGets++
      return new Response('game')
    }
    throw Error('Unexpected request')
  })

  for (const cancel of ['none', 'save', 'launch', 'both']) {
    await clearPackageCache()
    coreGets = mapGets = 0
    const save = new AbortController(), launch = new AbortController()
    const progress: number[] = []
    let half: () => void
    const partial = new Promise<void>(resolve => { half = resolve })
    const saving = saveCore('sample', save.signal, p => { if (p === 0.5) half() })
    await partial
    assert.equal(mapGets, 0)
    const playing = download(river, launch.signal, p => progress.push(p))
    const finished = Promise.allSettled([saving, playing])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(coreGets, 1)
    assert.equal(mapGets, 1, 'fetch the map without waiting for the core')
    assert.equal(progress.at(-1), 0.75, 'include two bytes that arrived before launch')
    if (cancel === 'save' || cancel === 'both') save.abort()
    if (cancel === 'launch' || cancel === 'both') launch.abort()
    assert.equal(responseSignal!.aborted, cancel === 'both')
    if (cancel !== 'both') {
      body!.enqueue(new TextEncoder().encode('re'))
      body!.close()
    }
    const [saved, launched] = await finished
    assert.equal(saved.status, save.signal.aborted ? 'rejected' : 'fulfilled')
    assert.equal(launched.status, launch.signal.aborted ? 'rejected' : 'fulfilled')
    if (saved.status === 'rejected') assert.equal(saved.reason.name, 'AbortError')
    if (launched.status === 'rejected') assert.equal(launched.reason.name, 'AbortError')
    else {
      assert.deepEqual(launched.value.scripts, ['core', 'game'])
      assert.equal(progress.at(-1), 1)
    }
    assert.deepEqual((await packageStorage()).cores, cancel === 'both' ? [] : ['sample'])
  }
})

test('a repeated asset has one transfer, independent names and one verified length', async t => {
  const shared = resource('hat', 'art')
  const core = [resource('', 'core'), shared, { ...shared, path: 'cap' }]
  const map = [resource('', 'map'), { ...shared, path: 'helmet' }]
  t.after(clearPackageCache)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    requests++
    for (const data of ['core', 'map', 'art']) if (fileURL(digest(data)) === path) return new Response(data)
    throw Error('Unexpected request')
  })
  const play = () => download(river, new AbortController().signal)
  const { assets } = await play()
  assert.equal(requests, 3)
  assert.equal(await assets.core.get('hat')?.text(), 'art')
  assert.equal(await assets.core.get('cap')?.text(), 'art')
  assert.equal(await assets.map.get('helmet')?.text(), 'art')
  assert.equal(assets.core.get('hat'), assets.map.get('helmet'), 'immutable bytes are shared')
  map[1].bytes++
  await assert.rejects(play(), /length/)
  assert.equal(requests, 3)
})
