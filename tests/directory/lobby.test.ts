import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import * as http from 'node:http'
import { createServer, request, type RequestListener, type Server } from 'node:http'
import { connect } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { listenDirectory } from '../../relay/directory/service.ts'
import { listenCommunity } from '../../relay/hosting/operator.ts'
import { serveSite } from '../../server/assets.ts'
import { fetchCatalog } from '../../web/catalog.ts'
import { listServers } from '../../web/network/directory.ts'
import { catalog as sample } from '../rooms/support.ts'

const catalog = { ...sample, revision: 'a'.repeat(64) }
const query = '/servers?gameId=example'
const filter = { gameId: 'example', modeId: 'pairs' }
const details = {
  ...filter, version: '1', mapId: 'solo',
  players: 2, places: 8, spectators: 0, space: 6, password: true, accountsOnly: false
}
const listing = { ...details, id: 'a'.repeat(32), name: 'Server aaaaaa' }
const snapshot = { revision: catalog.revision, servers: [listing] }

async function site(t: TestContext) {
  const root = pathToFileURL(await mkdtemp(fileURLToPath(new URL('./site-', import.meta.url))) + '/')
  const routes = new URL('routes.json', root)
  const page = { file: 'routes.json', type: 'text/html', bytes: 0, stored: 0, gzip: false, immutable: false }
  const json = new URL('catalog.json', root)
  const data = JSON.stringify(catalog)
  await writeFile(json, data)
  await writeFile(routes, JSON.stringify({
    '/': page, '/game': { ...page, hashes: ['example'] },
    '/catalog.json': { ...page, file: 'catalog.json', type: 'application/json', bytes: Buffer.byteLength(data) }
  }))
  t.after(async () => {
    await unlink(json)
    await unlink(routes)
    await rmdir(root)
  })
  return root
}

async function listen(t: TestContext, handle: RequestListener | Server) {
  const server = typeof handle === 'function' ? createServer(handle) : handle
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

test('directory reads require opt-in and leave the lobby and game policies unchanged', async t => {
  const root = await site(t)
  const origin = 'http://127.0.0.1:4201'
  for (const bad of ['https://127.0.0.1:4201', 'http://localhost:4201', 'http://127.1:4201',
    'http://user@127.0.0.1:4201', origin + '/', origin + '?to=other', origin + '#x',
    ...['', ':0', ':80', ':04201', ':65536'].map(port => 'http://127.0.0.1' + port)]) {
    await assert.rejects(serveSite(root, [], { origin: bad, catalog }), /origin/)
  }
  const plain = await listen(t, await serveSite(root))
  const lobby = await listen(t, await serveSite(root, [], { origin, catalog }))
  assert.equal((await fetch(plain + query)).status, 404)
  async function policy(url: string) {
    const response = await fetch(url, { method: 'HEAD' })
    assert.equal(response.status, 200)
    return response.headers.get('content-security-policy')
  }
  const original = await policy(plain)
  assert(original?.includes("connect-src 'self' blob:;"))
  assert.equal(await policy(lobby), original)
  assert.equal(await policy(lobby + '/game'), await policy(plain + '/game'))
})

test('only the configured local lobby offers visits to its own page', async t => {
  const root = await site(t)
  const community = await listenCommunity({ catalog })
  t.after(community.close)
  const ordinary = await listen(t, await serveSite(root))
  const listingOnly = await listen(t, await serveSite(root, [], { catalog, origin: community.origin }))
  const server = createServer(await serveSite(root, [], community))
  const lobby = await listen(t, server)
  const header = 'GameLobby-Operator'
  async function announced(url: string, headers?: Record<string, string>) {
    const response = await fetch(url, { headers })
    await response.body?.cancel()
    return response.headers.get(header)
  }
  const resource = '/catalog.json'
  assert.equal(await announced(ordinary + resource), null)
  assert.equal(await announced(listingOnly + resource), null)
  assert.equal(await announced(lobby + '/'), null)
  assert.equal(await announced(lobby + resource, { Origin: community.origin }), null)
  assert.equal(await announced(lobby + resource), community.origin)
  const bound = server.address()
  assert(bound && typeof bound === 'object')
  const wildcard = t.mock.method(server, 'address', () => ({ ...bound, address: '0.0.0.0' }))
  assert.equal(await announced(lobby + resource), null)
  wildcard.mock.restore()

  const read = globalThis.fetch
  const page = { location: new URL(lobby), window: {} }
  Object.assign(globalThis, page)
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'location')
    Reflect.deleteProperty(globalThis, 'window')
  })
  let relay = false, redirect = false, target = community.origin, accounts = ''
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    assert.equal(path, resource)
    const response = await read(lobby + path)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    // Keep the response body and address, but supply a different operator announcement.
    const headers = new Headers(response.headers)
    headers.set(header, target)
    if (relay) headers.set('X-GameLobby-Relay', '1')
    if (accounts) headers.set('X-GameLobby-Accounts', accounts)
    Object.defineProperties(response, { headers: { value: headers }, redirected: { value: redirect } })
    return response
  })
  assert.equal((await fetchCatalog()).directory, community.origin)
  assert.equal((await fetchCatalog()).accounts, undefined)
  // A page can have both, and it only takes a way for codes that it can explain.
  for (const [value, route] of [['mail', 'mail'], ['terminal', 'terminal'], ['1', undefined], ['Mail', undefined], ['mail, terminal', undefined]] as const) {
    accounts = value
    const found = await fetchCatalog()
    assert.deepEqual([found.directory, found.accounts], [community.origin, route])
  }
  accounts = 'mail'
  for (target of [lobby, 'https://example.invalid', community.origin + '/', community.origin + ', ' + lobby]) {
    assert.equal((await fetchCatalog()).directory, undefined)
  }
  target = community.origin
  relay = true
  assert.equal((await fetchCatalog()).directory, undefined)
  assert.equal((await fetchCatalog()).accounts, undefined, 'a relay has no accounts')
  relay = false
  redirect = true
  assert.equal((await fetchCatalog()).directory, undefined)
  redirect = false
  Object.assign(page.window, { gamelobby: {} })
  assert.equal((await fetchCatalog()).directory, undefined)
  assert.equal((await fetchCatalog()).accounts, undefined, 'the desktop app has no accounts')
})

test('a loopback connection cannot read listings through a wildcard listener', async t => {
  let calls = 0
  const origin = await listen(t, (_, res) => {
    calls++
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot))
  })
  const server = createServer(await serveSite(await site(t), [], { origin, catalog }))
  const lobby = await listen(t, server)
  const bound = server.address()
  assert(bound && typeof bound === 'object' && bound.address === '127.0.0.1')
  const wildcard = t.mock.method(server, 'address', () => ({ ...bound, address: '0.0.0.0' }))
  assert.equal((await fetch(lobby + query)).status, 421)
  assert.equal(calls, 0)
  wildcard.mock.restore()
  assert.deepEqual(await listServers(lobby, catalog, filter), { ok: true, servers: [listing] })
  assert.equal(calls, 1)
})

test('a configured HTTP proxy never sees the lobby’s directory query', { timeout: 5000 }, async t => {
  if (!('setGlobalProxyFromEnv' in http) || typeof http.setGlobalProxyFromEnv !== 'function') {
    return t.skip('This Node version has no global proxy switch')
  }
  let direct = 0, forwarded = 0
  const origin = await listen(t, (req, res) => {
    direct++
    assert.equal(req.url, query)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot))
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const proxy = createServer((_, res) => { forwarded++; res.writeHead(429).end() })
  proxy.on('connect', (_, socket) => { forwarded++; socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n') })
  const address = await listen(t, proxy)
  const restore = http.setGlobalProxyFromEnv({ HTTP_PROXY: address, NO_PROXY: '' })
  t.after(restore)
  const read = async (viaProxy: boolean) => {
    const req = request(lobby + query, viaProxy ? {} : { agent: false })
    req.end()
    const [response] = await once(req, 'response')
    response.resume()
    return response.statusCode
  }
  assert.equal(await read(true), 429)
  assert.equal(forwarded, 1)
  assert.equal(await read(false), 200)
  assert.equal(direct, 1)
  assert.equal(forwarded, 1)
})

test('the lobby lists matching games and modes with cross-origin directory access disabled', async t => {
  const directory = await listenDirectory({ catalog, approve: () => undefined })
  t.after(directory.close)
  const lease = directory.open(new AbortController().signal, { public: true, revision: catalog.revision, server: details })
  assert(lease)
  const lobby = await listen(t, await serveSite(await site(t), [], { origin: directory.origin, catalog }))
  const direct = await fetch(directory.origin + query, { headers: { Origin: lobby } })
  assert.equal(direct.status, 403)
  const expected = { ok: true, servers: [lease.current()] }
  assert.deepEqual(await listServers(lobby, catalog, { gameId: 'example' }), expected)
  assert.deepEqual(await listServers(lobby, catalog, filter), expected)
  assert.deepEqual(await listServers(lobby, catalog, { ...filter, modeId: 'dash' }), { ok: true, servers: [] })
})

test('a same-origin read rebuilds the query and discards ambient cookies and upstream headers', async t => {
  let calls = 0
  const origin = await listen(t, (req, res) => {
    calls++
    assert.equal(req.method, 'GET')
    assert.equal(req.url, query + '&modeId=pairs')
    for (const key of ['authorization', 'cookie', 'origin', 'referer', 'x-test']) assert.equal(req.headers[key], undefined)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sample=private',
      'Access-Control-Allow-Origin': '*', 'X-Test': 'private' }).end(JSON.stringify(snapshot))
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const response = await fetch(lobby + query + '&modeId=pairs', { headers: {
    Origin: lobby, 'Sec-Fetch-Site': 'same-origin', Cookie: 'sample=private', 'X-Test': 'private'
  } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  for (const key of ['set-cookie', 'access-control-allow-origin', 'x-test']) assert(!response.headers.has(key))
  assert.deepEqual(await response.json(), snapshot)
  assert.deepEqual(await listServers(lobby, catalog, filter), { ok: true, servers: [listing] })
  assert.equal(calls, 2)
})

test('foreign, authenticated and malformed requests never reach the directory', async t => {
  let calls = 0
  const origin = await listen(t, (_, res) => { calls++; res.end() })
  const lobby = await listen(t, await serveSite(await site(t), ['friends.test'], { origin, catalog }))
  const headers: HeadersInit[] = [
    { Origin: origin }, { Origin: 'null' }, { Origin: lobby + '/' }, { Referer: origin + '/' },
    { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site', Origin: lobby },
    { Authorization: 'sample' }, { 'Proxy-Authorization': 'sample' }, { 'Content-Encoding': 'gzip' }
  ]
  for (const header of headers) {
    const response = await fetch(lobby + query, { headers: header })
    assert(!response.ok)
    assert.equal(await response.text(), '')
  }
  for (const path of ['/servers', '/servers?gameId=unknown', '/servers?gameId=%65xample', query + '&gameId=other',
    query + '&modeId=', query + '&modeId=unknown', query + '&origin=' + origin, query + '&modeId=pairs&extra=1']) {
    assert.equal((await fetch(lobby + path)).status, 400)
  }
  for (const method of ['POST', 'HEAD', 'OPTIONS']) assert(!(await fetch(lobby + query, { method })).ok)
  const { host, port } = new URL(lobby)
  for (const headers of [
    ['Host', 'localhost:' + port], ['Host', 'friends.test:' + port], ['Host', '127.0.0.1:80'],
    ['Host', host, 'Host', host], ['Host', host, 'Origin', lobby, 'Origin', lobby],
    ['Host', host, 'Referer', lobby, 'Referer', origin],
    ['Host', host, 'Content-Length', '1'], ['Host', host, 'Transfer-Encoding', 'chunked']
  ]) {
    const req = request(lobby + query, { headers })
    req.end(headers.includes('Content-Length') ? 'x' : undefined)
    const [response] = await once(req, 'response')
    assert(response.statusCode >= 400)
    response.resume()
  }
  assert.equal(calls, 0)
})

test('only a revision mismatch produces a local conflict and the lobby never follows redirects', async t => {
  let status = 200
  let body: unknown = { ...snapshot, revision: 'b'.repeat(64) }
  let redirects = 0
  const target = await listen(t, (_, res) => { redirects++; res.end() })
  const origin = await listen(t, (_, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', Location: target }).end(JSON.stringify(body))
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const list = () => listServers(lobby, catalog, filter)
  const check = async (expected: number) => {
    const response = await fetch(lobby + query + '&modeId=pairs')
    assert.equal(response.status, expected)
    assert(!response.headers.has('location'))
    assert.equal(await response.text(), '')
  }
  await check(409)
  assert.deepEqual(await list(), { ok: false, reason: 'incompatible' })
  for (body of [
    { ...snapshot, revision: 'invalid' }, { ...snapshot, extra: 'private' }, { ...snapshot, servers: [listing, listing] },
    { ...snapshot, servers: [{ ...listing, modeId: 'dash' }] }, { ...snapshot, servers: [{ ...listing, secret: 'private' }] },
    'x'.repeat(32768)
  ]) await check(502)
  body = snapshot
  for (status of [302, 401, 409, 500]) await check(502)
  assert.equal(redirects, 0)
  status = 429
  await check(429)
  assert.deepEqual(await list(), { ok: false, reason: 'busy' })
})

test('closing a reader cancels its upstream request and frees capacity for that lobby', { timeout: 5000 }, async t => {
  let calls = 0
  const events = new EventEmitter()
  const origin = await listen(t, (_, res) => {
    if (++calls <= 4) {
      if (calls === 1) res.once('close', () => events.emit('cancelled'))
      if (calls === 4) events.emit('full')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot))
  })
  const root = await site(t)
  const lobby = await listen(t, await serveSite(root, [], { origin, catalog }))
  const other = await listen(t, await serveSite(root, [], { origin, catalog }))
  const controller = new AbortController()
  const pending = Array.from({ length: 4 }, () => listServers(lobby, catalog, filter, controller.signal))
  await once(events, 'full')
  assert.deepEqual(await listServers(lobby, catalog, filter), { ok: false, reason: 'busy' })
  assert.equal(calls, 4)
  assert.deepEqual(await listServers(other, catalog, filter), { ok: true, servers: [listing] })
  controller.abort()
  await once(events, 'cancelled')
  for (const result of await Promise.all(pending)) assert.deepEqual(result, { ok: false, reason: 'cancelled' })
  assert.deepEqual(await listServers(lobby, catalog, filter), { ok: true, servers: [listing] })
})

test('disconnecting drops all outstanding directory reads on one connection', { timeout: 5000 }, async t => {
  const events = new EventEmitter()
  let started = 0, closed = 0
  const origin = await listen(t, (_, res) => {
    res.once('close', () => { if (++closed === 3) events.emit('done') })
    if (++started === 3) events.emit('reading')
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const { port, host } = new URL(lobby)
  const socket = connect(Number(port), '127.0.0.1')
  t.after(() => { socket.destroy() })
  await once(socket, 'connect')
  const done = once(events, 'done')
  socket.write(('GET ' + query + ' HTTP/1.1\r\nHost: ' + host + '\r\n\r\n').repeat(3))
  await once(events, 'reading')
  socket.destroy()
  await done
  assert.equal(closed, 3)
})

test('unexpected protocol switches release every directory slot', { timeout: 5000 }, async t => {
  let switching = true
  const origin = await listen(t, (_, res) => {
    if (switching) res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'example' }).end()
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot))
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const read = () => fetch(lobby + query, { signal: AbortSignal.timeout(3000) })
  const failed = await Promise.all([read(), read(), read(), read()])
  for (const response of failed) {
    assert.equal(response.status, 502)
    assert.equal(await response.text(), '')
  }
  switching = false
  assert((await listServers(lobby, catalog, filter)).ok)
})

test('completed queries still count against the per-lobby request budget', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  let calls = 0
  const origin = await listen(t, (_, res) => {
    calls++
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot))
  })
  const lobby = await listen(t, await serveSite(await site(t), [], { origin, catalog }))
  const list = () => listServers(lobby, catalog, filter)
  for (let i = 0; i < 32; i++) assert((await list()).ok)
  assert.deepEqual(await list(), { ok: false, reason: 'busy' })
  assert.equal(calls, 32)
  now += 125
  assert((await list()).ok)
  assert.equal(calls, 33)
})
