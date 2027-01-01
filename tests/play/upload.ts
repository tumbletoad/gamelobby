import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { setTimeout as wait } from 'node:timers/promises'
import type { Page, Request, Response } from 'playwright-core'

/**
 * Share a single outgoing budget across the guests in a loopback test.
 * Only the test host is reachable. Browser contexts still own their HTTP
 * caches, connections and game traffic. The host plays on its usual link.
 */
export async function uploadLimit(base: string, mbps: number) {
  const local = new URL(base)
  assert.ok(local.protocol === 'http:' && local.hostname === '127.0.0.1' && local.port)
  assert.ok(Number.isFinite(mbps) && mbps > 0, 'Use a positive upload speed in Mbps')
  const live = new Set<Socket>()
  const stop = new AbortController()
  let available = 0
  let sent = 0

  async function* pace(source: AsyncIterable<Buffer>) {
    for await (const data of source) {
      // Reserve a small slice on the common clock before waiting. Other
      // connections get a turn between slices. Cap unused credit at 3 ms.
      for (let i = 0; i < data.length; i += 8192) {
        const part = data.subarray(i, i + 8192)
        const now = performance.now()
        available = Math.max(now - 3, available) + part.length / (mbps * 125)
        if (available > now) await wait(Math.ceil(available - now), null, { signal: stop.signal })
        sent += part.length
        yield part
      }
    }
  }

  const server = createServer({ allowHalfOpen: true }, guest => {
    const host = createConnection({ host: local.hostname, port: Number(local.port), allowHalfOpen: true })
    live.add(guest).add(host)
    // Let requests and player inputs through immediately. Closing a tab
    // during a download may interrupt both directions.
    guest.pipe(host)
    void pipeline(host, pace, guest).catch(() => {}).finally(() => {
      guest.destroy()
      host.destroy()
      live.delete(guest)
      live.delete(host)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    link(invitation: string) {
      const url = new URL(invitation)
      assert.ok(url.port === local.port && url.protocol === local.protocol)
      url.port = String(address.port)
      return url.href
    },
    bytes: () => sent,
    async close() {
      stop.abort()
      for (const socket of live) socket.destroy()
      const done = once(server, 'close')
      server.close()
      await done
    }
  }
}

/** Count a file as complete only once the browser reports its final byte. */
export function observeDownload(page: Page) {
  const requests = new Set<Request>()
  const lengths = new WeakMap<Request, number>()
  let complete = 0, bytes = 0, failed = 0
  const start = (r: Request) => {
    if (new URL(r.url()).pathname.startsWith('/files/')) requests.add(r)
  }
  const headers = (r: Response) => {
    if (!requests.has(r.request())) return
    const length = Number(r.headers()['content-length'])
    if (r.status() !== 200 || !Number.isSafeInteger(length) || length < 0) failed++
    lengths.set(r.request(), length)
  }
  const finish = (r: Request) => {
    if (!requests.has(r)) return
    complete++
    bytes += lengths.get(r) ?? NaN
  }
  const failure = (r: Request) => { if (requests.has(r)) failed++ }
  page.on('request', start).on('response', headers).on('requestfinished', finish).on('requestfailed', failure)
  return () => {
    page.off('request', start).off('response', headers).off('requestfinished', finish).off('requestfailed', failure)
    assert.ok(requests.size > 0, 'Download now must start a game request before launch')
    assert.ok(!failed && Number.isSafeInteger(bytes), 'Expected successful file requests with valid sizes')
    return { complete, inFlight: requests.size - complete, completedBytes: bytes }
  }
}
