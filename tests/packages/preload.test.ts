import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import timers from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { digest, Site } from '../../scripts/site'
import { serveSite } from '../../server/assets'
import { fileURL, preloadHeader } from '../../shared/package'
import { clearPackageCache, download, packageInventory, preload, removePackage, saveCore } from '../../web/packages'
import { saved } from '../../web/storage'

const choice = { gameId: 'sample', mapId: 'river' }
const manifest = '/play/sample/river/package.json'
const signal = new AbortController().signal
const file = (text: string, path = '') => ({ path, bytes: text.length, digest: digest(text) })
const core = [file('core'), file('art', 'tile')]
const map = [file('map'), file('art', 'shared')]
const bodies = new Map(['core', 'art', 'map'].map(text => [fileURL(digest(text)), text]))

function gate<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext, intercept?: (url: string, init: RequestInit, rate: string | null) => Promise<Response> | undefined) {
  t.after(clearPackageCache)
  const waits: number[] = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (resume: () => void, ms: number) => {
    if (ms > 750) return schedule(resume, ms)
    waits.push(ms)
    queueMicrotask(resume)
  })
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const rate = headers.get(preloadHeader)
    requests.push(url)
    if (rate) {
      assert.equal(init.priority, 'low')
      assert.equal(init.mode, 'same-origin')
      assert.equal(init.cache, 'no-store')
      assert.equal(headers.has('range'), false)
    }
    const response = intercept?.(url, init, rate)
    if (response) return response
    if (url === manifest) return Response.json({ core, map }, { headers })
    if (url === '/cores.json') return Response.json({ sample: core })
    assert.ok(bodies.has(url))
    return new Response(bodies.get(url), { headers })
  })
  return { waits, requests }
}

test('preload budgets serial requests, verifies shared files once and reuses a complete selection', async t => {
  const started = gate()
  const release = gate<Response>()
  const { waits, requests } = fixture(t, (url, _init, rate) => {
    assert.equal(rate, '32')
    if (url !== fileURL(core[0].digest)) return
    started.resolve()
    return release.promise
  })
  for (const invalid of [31, 32.5, 2049, Infinity, NaN]) {
    await assert.rejects(preload(choice, invalid, signal), RangeError)
  }
  assert.deepEqual(requests, [])
  const progress: number[] = []
  const loading = preload(choice, 32, signal, fraction => progress.push(fraction))
  await Promise.race([loading, started.promise])
  await timers.setImmediate()
  assert.deepEqual(requests, [manifest, fileURL(core[0].digest)])
  release.resolve(new Response('core', { headers: { [preloadHeader]: '32' } }))
  await loading
  assert.deepEqual(requests.splice(0), [manifest, ...bodies.keys()])
  assert.deepEqual(waits, [32, 32, 32, 32])
  assert.deepEqual(progress, [0.4, 0.7, 1])
  assert.deepEqual((await packageInventory()).sample.maps, ['river'])
  await preload(choice, 32, signal)
  assert.deepEqual(requests, [manifest])
})

test('a launch can read the manifest while a party save occupies an HTTP/1.1 connection pool', async t => {
  const texts = ['script', 'texture', 'icons', 'tools', 'sounds', 'models', 'level']
  const game = texts.slice(0, -1).map((text, i) => file(text, i ? text : ''))
  const level = [file('level')]
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
  const released = gate()
  let busy = true
  const { requests } = fixture(t, async (url, init) => {
    if (url === manifest) {
      if (streams.size >= 6) await released.promise
      init.signal!.throwIfAborted()
      return Response.json({ core: game, map: level })
    }
    const text = texts.find(x => fileURL(digest(x)) === url)!
    assert.ok(text)
    if (!busy) return new Response(text)
    return new Response(new ReadableStream({
      start(stream) {
        streams.set(text, stream)
        stream.enqueue(Uint8Array.of(text.charCodeAt(0)))
      }
    }))
  })
  const saving = saveCore('sample', signal, undefined, 'river')
  await timers.setImmediate()
  assert.ok(streams.size > 0)
  let received = 0
  const playing = download(choice, signal, undefined, undefined, n => { received = n })
  await timers.setImmediate()
  const joined = received
  for (let n = 1; n <= 3; n++) {
    t.mock.timers.tick(20_000)
    for (const [text, stream] of streams) stream.enqueue(Uint8Array.of(text.charCodeAt(n)))
    await timers.setImmediate()
  }
  t.mock.timers.tick(10_000)
  busy = false
  for (const [text, stream] of streams) {
    stream.enqueue(new TextEncoder().encode(text.slice(4)))
    stream.close()
  }
  released.resolve()
  const [, result] = await Promise.all([saving, playing])
  assert.equal(joined, streams.size, 'the launch immediately joins the active requests')
  assert.deepEqual(result.scripts, ['script', 'level'])
  assert.equal(requests.filter(url => url === manifest).length, 2)
  for (const text of texts) assert.equal(requests.filter(url => url === fileURL(digest(text))).length, 1)
})

test('foreground downloads retry a silent read but accept continuous progress beyond ten minutes', async t => {
  const started = gate()
  const text = 'x'.repeat(35)
  const target = fileURL(digest(text))
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = 0, calls = 0
  const { requests } = fixture(t, url => {
    if (url === '/cores.json') return Promise.resolve(Response.json({ sample: [file(text)] }))
    if (url !== target) return
    calls++
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; started.resolve() },
      cancel() { cancelled++ }
    })))
  })
  // Make fixed AbortSignal deadlines advance with the same clock as stalled reads.
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const fixed = new AbortController()
    setTimeout(() => fixed.abort(new DOMException('Deadline', 'TimeoutError')), ms)
    return fixed.signal
  })
  const loading = saveCore('sample', signal)
  await Promise.race([loading, started.promise])
  await timers.setImmediate()
  t.mock.timers.tick(30_000)
  await timers.setImmediate()
  assert.equal(cancelled, 1)
  assert.equal(calls, 2)
  for (const byte of new TextEncoder().encode(text)) {
    t.mock.timers.tick(20_000)
    stream.enqueue(Uint8Array.of(byte))
    await timers.setImmediate()
  }
  stream.close()
  await loading
  assert.deepEqual(requests, ['/cores.json', target, target])
})

test('a stalled map restarts without rereading the core or counting the prefix twice', async t => {
  const started = gate()
  let stall = true
  const target = fileURL(map[0].digest)
  const { requests } = fixture(t, (url, init) => {
    if (url !== target || !stall) return
    stall = false
    return Promise.resolve(new Response(new ReadableStream({
      start(source) { source.enqueue(new TextEncoder().encode('ma')) }
    }), { headers: init.headers }))
  })
  await saveCore('sample', signal)
  requests.length = 0
  const hashes = t.mock.method(crypto.subtle, 'digest')
  const progress: number[] = []
  const loading = preload(choice, 32, signal, fraction => {
    progress.push(fraction)
    if (fraction === 0.9) started.resolve()
  })
  await Promise.race([started.promise, loading])
  t.mock.timers.tick(30_000)
  await loading
  assert.deepEqual(requests.splice(0), [manifest, target, target])
  assert.deepEqual(progress, [0.4, 0.7, 0.9, 1])
  assert.equal(hashes.mock.callCount(), 3, 'verify one copy per digest, including the shared asset')

  const bytes = await saved(core[0])
  assert.ok(bytes)
  new Uint8Array(bytes).fill(0)
  await preload(choice, 32, signal)
  assert.deepEqual(requests, [manifest, fileURL(core[0].digest)], 'a cached core can still be corrupt')
  assert.equal(hashes.mock.callCount(), 7)
})

test('cancelling the request allowance sends no descriptor', async t => {
  const cancel = new AbortController()
  t.mock.method(globalThis, 'fetch', () => assert.fail('request started after cancellation'))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stopped = assert.rejects(preload(choice, 32, cancel.signal), { name: 'AbortError' })
  await timers.setImmediate()
  t.mock.timers.tick(31)
  cancel.abort()
  await stopped
  t.mock.timers.tick(1)
})

for (const stage of ['headers', 'descriptor', 'file']) for (const kind of ['preload', 'download']) {
  test('a stalled ' + kind + ' retries once and releases both attempts at ' + stage, async t => {
    const target = stage === 'file' ? fileURL(core[0].digest) : manifest
    const attempts: AbortSignal[] = []
    const streams: ReadableStream[] = []
    let cancelled = 0
    const { waits, requests } = fixture(t, (url, init) => {
      if (url !== target) return
      const current = init.signal!
      attempts.push(current)
      if (stage === 'headers') return new Promise((_resolve, reject) => {
        current.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true })
      })
      const body = new ReadableStream({
        start(source) { source.enqueue(new Uint8Array([99])) },
        cancel() { cancelled++ }
      })
      streams.push(body)
      return Promise.resolve(new Response(body, { headers: init.headers }))
    })
    const failed = assert.rejects(kind === 'preload' ? preload(choice, 32, signal) : download(choice, signal), /timed out/)
    for (let i = 0; i < 2; i++) {
      await timers.setImmediate()
      assert.equal(attempts.length, i + 1)
      const deadline = stage === 'headers' && kind === 'download' ? 120_000 : 30_000
      t.mock.timers.tick(deadline - 1)
      assert.equal(attempts[i].aborted, false)
      t.mock.timers.tick(1)
      assert.equal(attempts[i].aborted, true)
    }
    await failed
    assert.equal(cancelled, streams.length)
    assert.ok(streams.every(body => !body.locked))
    assert.equal(waits.filter(ms => ms === 750).length, 1)
    assert.equal(requests.filter(path => path === target).length, 2)
    assert.deepEqual((await packageInventory()).sample?.maps ?? [], [])
  })
}

test('only nonempty chunks renew the deadline and an external abort keeps its reason', async t => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = 0
  const { requests } = fixture(t, (url, init) => {
    if (url !== manifest) return
    return Promise.resolve(new Response(new ReadableStream({
      start(source) { stream = source },
      cancel() { cancelled++ }
    }), { headers: init.headers }))
  })
  const cancel = new AbortController()
  const reason = new Error('Queue changed')
  const stopped = assert.rejects(preload(choice, 32, cancel.signal), error => error === reason)
  await timers.setImmediate()
  for (const character of '{ "') {
    t.mock.timers.tick(20_000)
    stream.enqueue(new TextEncoder().encode(character))
    await timers.setImmediate()
  }
  assert.equal(cancelled, 0)
  t.mock.timers.tick(20_000)
  stream.enqueue(new Uint8Array())
  await timers.setImmediate()
  t.mock.timers.tick(10_000)
  await timers.setImmediate()
  assert.equal(cancelled, 1)
  cancel.abort(reason)
  await stopped
  t.mock.timers.tick(60_000)
  assert.equal(cancelled, 2)
  assert.deepEqual(requests, [manifest, manifest])
})

test('a refusal reports its HTTP status even without a preload echo and cancels the body', async t => {
  let cancelled = 0
  const { requests } = fixture(t, url => {
    if (url === manifest && cancelled) return
    const status = url === manifest ? 403 : 429
    return Promise.resolve(new Response(new ReadableStream({ cancel() { cancelled++ } }), { status }))
  })
  await assert.rejects(preload(choice, 32, signal), /HTTP 403/)
  await assert.rejects(preload(choice, 32, signal), /HTTP 429/)
  assert.deepEqual(requests, [manifest, manifest, fileURL(core[0].digest)])
  assert.equal(cancelled, 2)
})

test('missing rate confirmation and corrupt files fail without marking a map ready', async t => {
  let confirmed = false
  const { requests } = fixture(t, (url, init) => {
    if (!confirmed) return Promise.resolve(Response.json({ core, map }))
    if (url === fileURL(map[0].digest)) return Promise.resolve(new Response('bad', { headers: init.headers }))
  })
  await assert.rejects(preload(choice, 2048, signal), /confirm/)
  assert.deepEqual(requests, [manifest])
  confirmed = true
  await assert.rejects(preload(choice, 2048, signal), /verification/)
  assert.deepEqual((await packageInventory()).sample.maps, [])
})

test('abort, removal, replacement and foreground work interrupt an active background read', async t => {
  let started = gate()
  fixture(t, (url, init, rate) => {
    if (url !== fileURL(core[0].digest) || rate !== '32') return
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      started.resolve()
    })
  })
  for (const action of ['abort', 'remove', 'clear', 'replace', 'save', 'launch']) {
    await clearPackageCache()
    started = gate()
    const cancel = new AbortController()
    const interrupted = assert.rejects(preload(choice, 32, cancel.signal), { name: 'AbortError' })
    await Promise.race([started.promise, interrupted])
    if (action === 'abort') cancel.abort()
    if (action === 'remove') await removePackage('sample', 'river')
    if (action === 'clear') await clearPackageCache()
    if (action === 'replace') await preload(choice, 2048, signal)
    if (action === 'save') await saveCore('sample', signal, undefined, 'river')
    if (action === 'launch') assert.deepEqual((await download(choice, signal)).scripts, ['core', 'map'])
    await interrupted
    assert.deepEqual((await packageInventory()).sample?.maps ?? [],
      ['replace', 'save', 'launch'].includes(action) ? ['river'] : [], action)
  }
})

test('an automatic preload cannot displace an existing save or launch', async t => {
  const { requests } = fixture(t)
  for (const start of [() => saveCore('sample', signal), () => download(choice, signal)]) {
    const foreground = start()
    await assert.rejects(preload(choice, 32, signal), { name: 'AbortError' })
    await foreground
  }
  assert.equal(requests.filter(path => path === manifest).length, 1)
})

test('the host paces actual response bytes, including gzip, and stops on disconnect', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lobby-preload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const site = new Site(root)
  const plain = Buffer.concat(Array.from({ length: 80 }, (_, i) => Buffer.from(digest(String(i)), 'base64')))
  const zipped = Buffer.concat(Array(6).fill(plain))
  for (const body of [plain, zipped]) await site.write(fileURL(digest(body)), 'application/octet-stream', body)
  await site.write(manifest, 'application/json', '{}')
  await site.write('/cores.json', 'application/json', '{}')
  await site.finish()
  const serve = await serveSite(pathToFileURL(root + sep))
  const waits: number[] = [], chunks: number[] = []
  const server = createServer((req, res) => {
    const send = res.write.bind(res)
    t.mock.method(res, 'write', (chunk: Buffer) => {
      chunks.push(chunk.length)
      return send(chunk)
    })
    serve(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const headers = { [preloadHeader]: '32' }
  for (const rate of ['31', '32.0', '032', '32, 64', '2049']) {
    assert.equal((await fetch(base + manifest, { headers: { [preloadHeader]: rate } })).status, 400)
  }
  assert.equal((await fetch(base + '/cores.json', { headers })).status, 400)
  assert.equal((await fetch(base + manifest + '?rate=1', { headers })).status, 400)
  assert.equal((await fetch(base + manifest, { method: 'HEAD', headers })).status, 400)
  assert.equal((await fetch(base + fileURL(digest(plain)), { headers: { ...headers, range: 'bytes=1-' } })).status, 400)
  assert.equal((await fetch(base + manifest, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 400)
  const disconnected = gate()
  const cancel = new AbortController()
  let stop = false
  t.mock.method(timers, 'setTimeout', async (ms: number, _: unknown, options: { signal: AbortSignal }) => {
    waits.push(ms)
    if (stop) {
      options.signal.addEventListener('abort', () => disconnected.resolve(), { once: true })
      cancel.abort()
      await disconnected.promise
      options.signal.throwIfAborted()
    }
  })
  for (const [body, encoding, rate] of [[plain, 'identity', 32], [zipped, 'gzip', 64], [zipped, 'identity', 2048]] as const) {
    const response = await fetch(base + fileURL(digest(body)), {
      headers: { [preloadHeader]: String(rate), 'accept-encoding': encoding }
    })
    assert.equal(response.headers.get(preloadHeader), String(rate))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('content-encoding'), encoding === 'gzip' ? 'gzip' : null)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), body)
    assert.equal(chunks.reduce((sum, n) => sum + n, 0), Number(response.headers.get('content-length')))
    assert.ok(chunks.length > 1 && chunks.every(size => size <= Math.min(16384, rate * 32)))
    assert.deepEqual(waits.splice(0), chunks.splice(0).map(size => Math.ceil(size * 1000 / (rate * 1024))))
  }
  const descriptor = await fetch(base + manifest, { headers })
  assert.equal(descriptor.headers.get(preloadHeader), '32')
  await descriptor.json()
  assert.deepEqual(waits.splice(0), [1], 'even the smallest descriptor is paced')
  chunks.length = 0
  stop = true
  await assert.rejects(fetch(base + fileURL(digest(plain)), { headers, signal: cancel.signal }), { name: 'AbortError' })
  await disconnected.promise
  assert.deepEqual(chunks, [])
})
