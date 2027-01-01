import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { Page } from 'playwright-core'
import { observeDownload, uploadLimit } from './upload.ts'

test('three guests use one upload budget and keep their own responses', async t => {
  const size = 240_000
  const server = createServer((request, response) => {
    response.end(Buffer.alloc(size, Number(request.url!.slice(1))))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/'
  const mbps = 8
  const pipe = await uploadLimit(base, mbps)
  t.after(() => pipe.close())
  const link = pipe.link(base + '#join=ABCDEFGH')
  assert.notEqual(new URL(link).port, new URL(base).port)
  assert.equal(new URL(link).hash, '#join=ABCDEFGH')
  const t0 = performance.now()
  await Promise.all([1, 2, 3].map(async id => {
    const response = await fetch(pipe.link(base + id))
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(size, id))
  }))
  const elapsed = performance.now() - t0
  assert.ok(pipe.bytes() >= 3 * size)
  assert.ok(elapsed >= 3 * size / (125 * mbps) - 5, 'the three transfers cannot each spend the full budget')
})

test('the upload test stays on loopback', async () => {
  await assert.rejects(uploadLimit('http://0.0.0.0:4000', 5))
  await assert.rejects(uploadLimit('http://127.0.0.1:4000', 0))
})

test('a head start counts finished files separately from outstanding requests', () => {
  function sample(sizes: (string | undefined)[], status = 200, interrupted = false) {
    const page = new EventEmitter()
    const read = observeDownload(page as unknown as Page)
    page.emit('request', { url: () => 'http://127.0.0.1/play/arena/sluice/package.json' })
    for (const [i, value] of sizes.entries()) {
      const file = { url: () => 'http://127.0.0.1/files/' + i }
      page.emit('request', file)
      page.emit('response', {
        request: () => file,
        headers: () => ({ 'content-length': value }),
        status: () => status
      })
      // Even if we know the size of the final response, it is still arriving.
      if (i < sizes.length - 1) page.emit('requestfinished', file)
      else if (interrupted) page.emit('requestfailed', file)
    }
    try { return read() } finally { assert.deepEqual(page.eventNames(), []) }
  }
  assert.deepEqual(sample(['51', '80', '19']), { complete: 2, inFlight: 1, completedBytes: 131 })
  assert.deepEqual(sample(['51']), { complete: 0, inFlight: 1, completedBytes: 0 })
  assert.throws(() => sample([]), /start a game request/)
  assert.throws(() => sample(['2'], 404), /successful file requests/)
  assert.throws(() => sample([undefined, '19']), /valid sizes/)
  assert.throws(() => sample(['2'], 200, true), /successful file requests/)
})
