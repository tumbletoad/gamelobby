import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import { clearPackageCache, download, packageStorage, saveCore, VerificationError } from '../../web/packages'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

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
  assert.deepEqual(await packageStorage(), { bytes: 8, persistent: false, cores: ['sample'], remaining: null })
  const { scripts } = await download(river, signal)
  assert.deepEqual(scripts, ['core', 'map'])
  assert.deepEqual(visited.splice(0), [fileURL(map.digest)])
  core[0] = resource('', 'next')
  assert.deepEqual((await packageStorage()).cores, [])
  await clearPackageCache()
  assert.equal((await packageStorage()).bytes, 0)
})

test('a party saves just its chosen map and the core, counting shared files once', async t => {
  const script = resource('', 'core')
  const shared = resource('hat', 'art')
  const core = [script, shared, resource('empty', '')]
  const map = [resource('', 'map'), { ...shared, path: 'helmet' }, resource('river', 'stream')]
  const bank = { ...river, mapId: 'bank' }
  const visited: string[] = []
  const signal = new AbortController().signal
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    if (path === '/play/sample/bank/package.json') return Response.json({ core, map: [resource('', 'bank')] })
    visited.push(path)
    for (const data of ['core', 'art', 'map', 'stream', 'bank']) if (fileURL(digest(data)) === path) return new Response(data)
    throw Error('Unexpected request')
  })

  assert.deepEqual(await packageStorage(river), { bytes: 0, persistent: false, cores: [], remaining: 16 })
  assert.deepEqual(visited, [], 'asking about the map does not download any assets')
  await saveCore('sample', signal)
  assert.deepEqual((await packageStorage(river)).remaining, 9)
  const progress: number[] = []
  await saveCore('sample', signal, p => progress.push(p), 'river')
  assert.equal(progress.at(-1), 1)
  assert.ok(progress.every((p, i) => p > (progress[i - 1] ?? 0) && p <= 1))
  assert.deepEqual(visited.splice(0).sort(), [script, shared, map[0], map[2]].map(f => fileURL(f.digest)).sort())
  assert.deepEqual(await packageStorage(river), { bytes: 16, persistent: false, cores: ['sample'], remaining: 0 })
  assert.equal((await packageStorage(bank)).remaining, 4)
  assert.deepEqual((await download(river, signal)).scripts, ['core', 'map'])
  assert.deepEqual(visited, [], 'launch shares every saved file')
  assert.deepEqual((await download(bank, signal)).scripts, ['core', 'bank'])
  assert.deepEqual(visited, [fileURL(digest('bank'))])
  assert.equal((await packageStorage(river)).remaining, 0)
  map[2] = resource('river', 'current')
  assert.equal((await packageStorage(river)).remaining, 7, 'a changed map cannot inherit complete status')
  core[0] = resource('', 'new')
  assert.equal((await packageStorage(river)).remaining, 10)
})

test('an absent or invalid map descriptor cannot claim that a map is stored', async t => {
  const core = [resource('', 'core')]
  let reply = () => Response.json({ core, map: [resource('', 'map')] })
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/sample/river/package.json') return reply()
    if (path === fileURL(digest('core'))) return new Response('core')
    if (path === fileURL(digest('map'))) return new Response('map')
    throw Error('Unexpected request')
  })
  const save = () => saveCore('sample', new AbortController().signal, undefined, 'river')
  await save()
  reply = () => new Response(null, { status: 404 })
  assert.equal((await packageStorage(river)).remaining, null)
  await assert.rejects(save(), error => error instanceof Error && !(error instanceof VerificationError))
  for (reply of [
    () => new Response('{'),
    () => Response.json(null),
    () => Response.json({ core }),
    () => Response.json({ core, map: [resource('', 'map'), null] }),
    () => Response.json({ core, map: [] }),
    () => Response.json({ core, map: [resource('', '')] }),
    () => Response.json({ core, map: [{ ...core[0], bytes: 8 }] }),
    () => Response.json({ core, map: [{ ...resource('', 'map'), bytes: Number.MAX_SAFE_INTEGER + 1 }] }),
    () => Response.json({ core, map: [{ ...resource('', 'map'), bytes: Number.MAX_SAFE_INTEGER }] })
  ]) {
    assert.equal((await packageStorage(river)).remaining, null)
    await assert.rejects(save(), VerificationError)
  }
  assert.deepEqual((await packageStorage()).cores, ['sample'])
})

test('large descriptors count shared bytes once without reserving the advertised memory before a response', async t => {
  t.after(clearPackageCache)
  const script = resource('', 'core'), path = resource('scenery', 'mesh')
  const core = [script, { ...path, bytes: 5_000_000_000 }]
  const map = [resource('', 'map'), { ...core[1], path: 'copy' }]
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('package.json')) return Response.json({ core, map })
    if (url === '/cores.json') return Response.json({ sample: core })
    if (url === fileURL(path.digest)) {
      requests++
      return new Response(null, { status: 404 })
    }
    return new Response(url === fileURL(script.digest) ? 'core' : 'map')
  })
  assert.equal((await packageStorage(river)).remaining, 5_000_000_007)
  core[1].bytes = map[1].bytes = Number.MAX_SAFE_INTEGER - 7
  await assert.rejects(download(river, new AbortController().signal), /Download failed/)
  assert.equal(requests, 1)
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
    assert.deepEqual(await packageStorage(), { bytes: 4, persistent: false, cores: null, remaining: null })
  }
  index = () => Response.json({ sample: core })
  assert.deepEqual((await packageStorage()).cores, ['sample'])
  await clearPackageCache()
  assert.deepEqual((await packageStorage()).cores, [])
})

test('a launch reports bytes even inside one percent, once per digest and before verified completion', async t => {
  const source = 'x'.repeat(1000)
  const script = resource('', source)
  let gets = 0
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core: [script], map: [script] })
    if (path !== fileURL(script.digest)) throw Error('Unexpected request')
    gets++
    return new Response(new ReadableStream({
      start(controller) {
        for (const piece of ['x', 'x', source.slice(2)]) controller.enqueue(new TextEncoder().encode(piece))
        controller.close()
      }
    }))
  })
  for (const cached of [false, true]) {
    const calls: number[][] = []
    await download(river, new AbortController().signal, p => calls.push([p]), undefined,
      (received, total) => calls.push([received, total]))
    assert.deepEqual(calls, [...(cached ? [] : [[1, 1000], [2, 1000]]), [1000, 1000], [1]])
    assert.equal(gets, 1)
  }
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
  const seen: number[] = []
  const { scripts } = await download(river, new AbortController().signal, p => progress.push(p), undefined,
    n => seen.push(n))
  assert.equal(seen.at(-1), 8)
  assert.equal(seen.length, 3)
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
      await assert.rejects(saveCore('sample', new AbortController().signal), VerificationError)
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

test('launch catches a party save mid-map, and choosing a different map frees that transfer', async t => {
  const script = resource('', 'core')
  const map = resource('', 'game')
  const bank = { ...river, mapId: 'bank' }
  t.after(clearPackageCache)
  let pending: ReadableStreamDefaultController<Uint8Array>
  let requests: string[] = []
  let active: AbortSignal
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/cores.json') return Response.json({ sample: [script] })
    if (path === '/play/sample/river/package.json') return Response.json({ core: [script], map: [map] })
    if (path === '/play/sample/bank/package.json') return Response.json({ core: [script], map: [resource('', 'bank')] })
    requests.push(path)
    if (path === fileURL(script.digest)) return new Response('core')
    if (path === fileURL(digest('bank'))) return new Response('bank')
    if (path !== fileURL(map.digest)) throw Error('Unexpected request')
    active = init.signal!
    return new Response(new ReadableStream({
      start(source) {
        pending = source
        source.enqueue(new TextEncoder().encode('ga'))
        active.addEventListener('abort', () => source.error(active.reason))
      }
    }))
  })

  for (const change of [false, true]) {
    await clearPackageCache()
    requests = []
    const control = new AbortController()
    const signal = new AbortController().signal
    await saveCore('sample', signal)
    let ready: () => void
    const partial = new Promise<void>(resolve => { ready = resolve })
    const saving = saveCore('sample', control.signal, p => { if (p === 0.75) ready() }, 'river')
    await partial
    assert.equal((await packageStorage(river)).remaining, 4)
    const cancelled = assert.rejects(saving, { name: 'AbortError' })
    const playing = download(change ? bank : river, signal)
    await new Promise(resolve => setImmediate(resolve))
    if (!change) {
      control.abort()
      pending!.enqueue(new TextEncoder().encode('me'))
      pending!.close()
    }
    await cancelled
    assert.equal(active!.aborted, change)
    assert.deepEqual((await playing).scripts, ['core', change ? 'bank' : 'game'])
    assert.deepEqual(requests.sort(), ['core', 'game', ...(change ? ['bank'] : [])].map(x => fileURL(digest(x))).sort())
    assert.equal((await packageStorage(river)).remaining, change ? 4 : 0)
  }
})

test('changing maps preserves a partial core file beyond the first batch and drops the old map', async t => {
  const small = Array.from({ length: 10 }, (_, n) => 'cap' + n)
  const data = 'z'.repeat(1000)
  const core = [resource('', 'run'), ...small.map(x => resource(x, x)), resource('big', data)]
  const map = resource('', 'old')
  const bank = { ...river, mapId: 'bank' }
  t.after(clearPackageCache)
  let coreGets = 0, oldMap: AbortSignal, held: AbortSignal, pending: ReadableStreamDefaultController<Uint8Array>
  let oldBegan: () => void
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/cores.json') return Response.json({ sample: core })
    if (path === '/play/sample/river/package.json') return Response.json({ core, map: [map] })
    if (path === '/play/sample/bank/package.json') return Response.json({ core, map: [resource('', 'new')] })
    const signal = init.signal!
    if (path === fileURL(digest(data))) {
      held = signal
      coreGets++
      return new Response(new ReadableStream({
        start(body) {
          pending = body
          body.enqueue(new TextEncoder().encode(data.slice(0, 900)))
          signal.addEventListener('abort', () => body.error(signal.reason))
        }
      }))
    }
    if (path === fileURL(map.digest)) {
      oldMap = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
        oldBegan()
      })
    }
    for (const x of ['run', 'new', ...small]) if (path === fileURL(digest(x))) return new Response(x)
    throw Error('Unexpected request')
  })

  for (const change of ['core', 'map', 'launch', 'cancel']) {
    await clearPackageCache()
    coreGets = 0
    const began = new Promise<void>(resolve => { oldBegan = resolve })
    const cancel = new AbortController()
    const first = saveCore('sample', new AbortController().signal, undefined, 'river')
    await began
    const dropped = assert.rejects(first, { name: 'AbortError' })
    const next = change === 'launch'
      ? download(bank, cancel.signal)
      : saveCore('sample', cancel.signal, undefined, change === 'map' ? 'bank' : undefined)
    await dropped
    assert.ok(oldMap!.aborted)
    assert.equal(held!.aborted, false, 'the replacement still needs the core')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(coreGets, 1, change)
    if (change === 'cancel') {
      // The short files can still be in Web Crypto when the old map is
      // dropped. Cancel once only the held core and dropped map are missing.
      const missing = data.length + map.bytes
      const deadline = AbortSignal.timeout(5000)
      while ((await packageStorage(river)).remaining !== missing) {
        deadline.throwIfAborted()
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      cancel.abort()
      await assert.rejects(next, { name: 'AbortError' })
      assert.equal(held!.aborted, true)
      assert.equal((await packageStorage(river)).remaining, missing)
    } else {
      pending!.enqueue(new TextEncoder().encode(data.slice(900)))
      pending!.close()
      await next
      assert.equal((await packageStorage(bank)).remaining, change === 'core' ? 3 : 0)
      assert.equal((await packageStorage(river)).remaining, 3)
    }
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
  await assert.rejects(play(), error => error instanceof VerificationError && /length/.test(error.message))
  assert.equal(requests, 3)
})

test('the first use of a shared file wins across packages and both scripts must be ready', async t => {
  const shared = resource('helmet', 'art')
  const core = [resource('', 'body'), { ...shared, path: 'music/art', later: true },
    { ...resource('music/theme', 'audio'), later: true }]
  const map = [resource('', 'rules'), shared, { ...resource('music/other', 'audio'), later: true }]
  const reads: string[] = []
  const requested = gate()
  const art = gate()
  const audio = gate()
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    const value = ['body', 'rules', 'art', 'audio'].find(text => fileURL(digest(text)) === path)
    assert.ok(value)
    reads.push(value)
    if (reads.length === 4) requested.resolve()
    if (value === 'audio') await audio.promise
    if (value === 'art') await art.promise
    return new Response(value)
  })
  let starts = 0
  const preparing = gate()
  const complete = download(river, new AbortController().signal, undefined, (scripts, files) => {
    starts++
    assert.deepEqual(scripts, ['body', 'rules'])
    assert.ok(files.map.has('helmet'))
    assert.equal(files.map.get('helmet'), files.core.get('music/art'))
    assert.ok(!files.map.has('music/other'))
    assert.ok(!files.core.has('music/theme'))
    preparing.resolve()
  })
  await Promise.race([requested.promise, complete])
  assert.equal(starts, 0)
  assert.deepEqual([...reads].sort(), ['art', 'audio', 'body', 'rules'])
  art.resolve()
  await Promise.race([preparing.promise, complete])
  audio.resolve()
  const { assets, extra } = await complete
  assert.equal(starts, 1)
  assert.ok(extra)
  assert.deepEqual([...extra.core.keys()], ['music/theme'])
  assert.deepEqual([...extra.map.keys()], ['music/other'])
  assert.equal(extra.core.get('music/theme'), assets.map.get('music/other'))
  assert.equal(await assets.map.get('music/other')?.text(), 'audio')
  assert.equal(await assets.core.get('music/art')?.text(), 'art')
  assert.equal(reads.length, 4)
})

test('an unfinished party download can supply the last file to a launch even after cancellation', async t => {
  const clip = { ...resource('sound/click', 'click'), later: true }
  const core = [resource('', 'body'), clip]
  const map = [resource('', 'play'), { ...clip, path: 'sound/echo' }]
  const pending = gate()
  const started = gate()
  const opened = gate()
  const stop = new AbortController()
  let reads = 0
  t.after(clearPackageCache)
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/play/sample/river/package.json') return Response.json({ core, map })
    if (path === fileURL(digest('body'))) return new Response('body')
    if (path === fileURL(digest('play'))) return new Response('play')
    assert.equal(path, fileURL(clip.digest))
    reads++
    started.resolve()
    await pending.promise
    init.signal!.throwIfAborted()
    return new Response('click')
  })
  const saving = saveCore('sample', stop.signal, undefined, 'river')
  await Promise.race([started.promise, saving])
  const progress: number[] = []
  const loaded = download(river, new AbortController().signal, p => progress.push(p), (scripts, files) => {
    assert.deepEqual(scripts, ['body', 'play'])
    assert.equal(files.core.size + files.map.size, 0)
    opened.resolve()
  })
  try {
    await Promise.race([opened.promise, loaded])
    assert.ok(!progress.includes(1))
    const cancelled = assert.rejects(saving, { name: 'AbortError' })
    stop.abort()
    await cancelled
  } finally { pending.resolve() }
  const { extra } = await loaded
  assert.ok(extra)
  assert.equal(await extra.core.get(clip.path)?.text(), 'click')
  assert.equal(extra.map.get('sound/echo'), extra.core.get(clip.path))
  assert.equal(reads, 1)
  assert.deepEqual(progress.filter(value => value === 1), [1])
})
