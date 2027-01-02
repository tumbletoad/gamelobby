import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { getEventListeners, once } from 'node:events'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { test, type TestContext } from 'node:test'
import { listenDirectory, refreshWindowMs } from '../../relay/directory/service.ts'
import { serverLimit, type Publication, type ServerListing } from '../../shared/directory.ts'
import { listServers } from '../../web/network/directory.ts'
import { catalog as sample } from '../rooms/support.ts'

const catalog = {
  ...sample, revision: 'a'.repeat(64), games: sample.games.map(game => ({ ...game, version: '1.2.3' }))
}
const filter = { gameId: 'example' }
const details = {
  ...filter, mapId: 'solo', version: '1.2.3', players: 2, places: 8, spectators: 3, password: true, accountsOnly: false
}
const publication: Publication = { public: true, revision: catalog.revision, server: details }

async function fixture(t: TestContext, readOrigin?: string) {
  const approvals = new Map<string, AbortController>()
  function approve() {
    const bearer = randomBytes(32).toString('base64url')
    const controller = new AbortController()
    approvals.set(bearer, controller)
    return { bearer, signal: controller.signal, revoke: () => controller.abort() }
  }
  let time = 0
  const { origin, open, reserve, close } = await listenDirectory({
    catalog, readOrigin, approve: bearer => approvals.get(bearer)?.signal, now: () => time
  })
  t.after(close)
  const host = approve()
  function write(method: string, path: string, body?: unknown, bearer = host.bearer) {
    return fetch(origin + path, {
      method, headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  }
  async function publish(owner = host, server = details): Promise<ServerListing> {
    const response = await write('POST', '/servers', { ...publication, server }, owner.bearer)
    assert.equal(response.status, 201)
    return response.json()
  }
  const list = (gameId = filter.gameId, modeId?: string) => listServers(origin, catalog, { gameId, modeId })
  return { origin, open, reserve, close, approve, host, write, publish, list, advance(ms: number) { time += ms } }
}

test('a reservation stays private until a successful operator renewal publishes its new snapshot', async t => {
  const { reserve, open, host, write, list, advance } = await fixture(t)
  const invalid = { ...publication, revision: 'b'.repeat(64) }
  assert.equal(reserve(host.signal, invalid), undefined)
  const lease = reserve(host.signal, publication)
  assert(lease)
  assert.equal(lease.current(), undefined)
  assert.deepEqual(await list(), { ok: true, servers: [] })
  assert.equal(open(host.signal, publication), undefined)
  assert.equal(reserve(host.signal, publication), undefined)
  assert.equal((await write('POST', '/servers', publication)).status, 409)
  const path = '/servers/' + lease.id
  assert.equal((await write('PUT', path, publication)).status, 404)
  assert.equal((await write('DELETE', path)).status, 404)
  advance(refreshWindowMs - 1)
  assert(!lease.renew(invalid))
  assert.equal(lease.current(), undefined)
  assert.deepEqual(await list(), { ok: true, servers: [] })
  const server = { ...details, players: 5, modeId: 'pairs' }
  assert(lease.renew({ ...publication, server }))
  advance(1)
  const row = { ...server, id: lease.id, name: 'Server ' + lease.id.slice(0, 6) }
  assert.deepEqual(lease.current(), row)
  assert.deepEqual(await list('example', 'pairs'), { ok: true, servers: [row] })
})

test('expired, withdrawn and revoked reservations cannot be published', async t => {
  const { reserve, host, advance, list } = await fixture(t)
  const expired = reserve(host.signal, publication)
  assert(expired)
  advance(refreshWindowMs - 1)
  assert(!expired.renew({ ...publication, server: { ...details, players: 9 } }))
  advance(1)
  assert(!expired.renew(publication))
  assert(expired.signal.aborted)
  const withdrawn = reserve(host.signal, publication)
  assert(withdrawn)
  withdrawn.close()
  assert(withdrawn.signal.aborted)
  const revoked = reserve(host.signal, publication)
  assert(revoked)
  assert(!withdrawn.renew(publication))
  host.revoke()
  assert(revoked.signal.aborted)
  assert(!revoked.renew(publication))
  assert.deepEqual(await list(), { ok: true, servers: [] })
})

test('operator and HTTP hosts share one directory but cannot take over each other’s listings', async t => {
  const { open, host, approve, publish, write, list } = await fixture(t)
  const lease = open(host.signal, publication)
  assert(lease)
  const row = lease.current()
  assert.equal(row?.id, lease.id)
  assert.equal(open(host.signal, publication), undefined)
  assert.equal((await write('POST', '/servers', publication)).status, 409)
  const path = '/servers/' + lease.id
  const update = { ...publication, server: { ...details, modeId: 'pairs', players: 5 } }
  assert.equal((await write('PUT', path, update)).status, 404)
  assert.equal((await write('DELETE', path)).status, 404)
  const client = approve()
  const httpRow = await publish(client)
  assert.equal(open(client.signal, publication), undefined)
  assert.deepEqual(await list(), { ok: true, servers: [row, httpRow] })
  assert(lease.renew(update))
  assert.deepEqual(await list('example', 'pairs'), { ok: true, servers: [{ ...row, ...update.server }] })
  lease.close()
  assert(lease.signal.aborted)
  const replacement = await publish()
  assert(!lease.renew(publication))
  lease.close()
  assert.deepEqual(await list(), { ok: true, servers: [httpRow, replacement] })
})

test('operator input and output are detached and only valid snapshots renew the lease', async t => {
  const { open, host, list, advance } = await fixture(t)
  const invalid = [
    null, { ...publication, public: false }, { ...publication, revision: 'b'.repeat(64) },
    { ...publication, private: undefined }, { ...publication, [Symbol()]: 'hidden' },
    ...[{ code: 'private' }, { players: NaN }, { version: '2.0.0' }, { modeId: 'unknown' },
      { spectators: 65 }, { accountsOnly: 1 }].map(patch => ({ ...publication, server: { ...details, ...patch } })),
    { ...publication, server: Object.defineProperty({ ...details }, 'secret', { value: 'hidden' }) },
    { ...publication, get server() { throw new Error('unexpected getter') } }
  ] as Publication[]
  for (const body of invalid) assert.equal(open(host.signal, body), undefined)
  const input = structuredClone(publication)
  const lease = open(host.signal, input)
  assert(lease)
  input.server.players = 6
  const snapshot = lease.current()
  assert(snapshot)
  assert.equal(snapshot.players, details.players)
  snapshot.players = 7
  assert.equal(lease.current()?.players, details.players)
  assert(lease.renew(input))
  input.server.players = 8
  advance(refreshWindowMs - 1)
  for (const body of invalid) assert(!lease.renew(body))
  assert.deepEqual(await list(), { ok: true, servers: [{ ...snapshot, players: 6 }] })
  advance(1)
  assert.equal(lease.current(), undefined)
  assert(lease.signal.aborted)
  assert(!lease.renew(publication))
})

test('idle expiry follows renewals and releases the owner listener without a read or write', async t => {
  const { open, host, advance } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { advance(ms); t.mock.timers.tick(ms) }
  const lease = open(host.signal, publication)
  assert(lease)
  tick(refreshWindowMs - 1)
  assert(lease.renew(publication))
  tick(1)
  assert(!lease.signal.aborted)
  tick(refreshWindowMs - 2)
  assert(!lease.signal.aborted)
  tick(1)
  assert(lease.signal.aborted)
  assert.equal(getEventListeners(host.signal, 'abort').length, 0)
})

test('expiry callbacks can replace a listing without giving its old handle control', async t => {
  const { open, host, advance } = await fixture(t)
  const lease = open(host.signal, publication)
  assert(lease)
  let next: ReturnType<typeof open>
  lease.signal.addEventListener('abort', () => {
    next = open(host.signal, publication)
    lease.close()
  })
  advance(refreshWindowMs)
  assert(!lease.renew(publication))
  assert(next)
  assert.notEqual(next.id, lease.id)
  assert.equal(lease.current(), undefined)
  assert.equal(next.current()?.id, next.id)
  host.revoke()
  assert(next.signal.aborted)
  assert.equal(getEventListeners(host.signal, 'abort').length, 0)
  assert.equal(open(host.signal, publication), undefined)
})

test('shutdown blocks re-entry and releases leases and listeners immediately', async t => {
  const { open, host, approve, close } = await fixture(t)
  const lease = open(host.signal, publication)
  const second = open(approve().signal, publication)
  assert(lease && second)
  let reopened: ReturnType<typeof open>
  lease.signal.addEventListener('abort', () => {
    reopened = open(host.signal, publication)
    void close()
  })
  const done = close()
  assert(lease.signal.aborted && second.signal.aborted)
  assert.equal(reopened, undefined)
  assert.equal(getEventListeners(host.signal, 'abort').length, 0)
  await done
  assert.equal(open(host.signal, publication), undefined)
  assert.equal(second.current(), undefined)
  assert(!second.renew(publication))
})

test('only opt-in listings appear, with no host identity, location, ping or party data', async t => {
  const { origin, list, publish, write, host, approve } = await fixture(t)
  assert.deepEqual(await list(), { ok: true, servers: [] })
  for (const body of [details, { ...publication, public: false }, { ...publication, public: 1 },
    { ...publication, public: undefined }, { ...publication, code: 'ABCDEFGH' }]) {
    assert.equal((await write('POST', '/servers', body)).status, 400)
  }
  assert.deepEqual(await list(), { ok: true, servers: [] })
  const row = await publish()
  assert.match(row.id, /^[a-f0-9]{32}$/)
  assert.deepEqual(row, { ...details, id: row.id, name: 'Server ' + row.id.slice(0, 6) })
  const response = await fetch(origin + '/servers?gameId=example')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.has('set-cookie'), false)
  const text = await response.text()
  assert(!text.includes(host.bearer))
  assert.deepEqual(JSON.parse(text), { revision: catalog.revision, servers: [row] })
  const second = await publish(approve(), { ...details, gameId: 'other', mapId: 'race' })
  assert.deepEqual(await list('other'), { ok: true, servers: [second] })
  const alternative = { ...details, modeId: 'pairs', players: 8, password: false, accountsOnly: true }
  const third = await publish(approve(), alternative)
  assert.deepEqual(await list(), { ok: true, servers: [row, third] })
  assert.deepEqual(await list('example', 'pairs'), { ok: true, servers: [third] })
  assert.deepEqual(await list('example', 'dash'), { ok: true, servers: [] })
})

test('updates require the current approval and listing, including after withdrawal and revocation', async t => {
  const { origin, publish, list, write, approve, host } = await fixture(t)
  const path = '/servers'
  assert.equal((await fetch(origin + path, { method: 'POST' })).status, 403)
  assert.equal((await write('POST', path, publication, 'x'.repeat(43))).status, 403)
  const row = await publish()
  const route = path + '/' + row.id
  const guest = approve()
  assert.equal((await write('POST', path, publication)).status, 409)
  assert.equal((await write('PUT', route, publication, guest.bearer)).status, 404)
  assert.equal((await write('DELETE', route, undefined, guest.bearer)).status, 404)
  assert.equal((await write('PUT', route, publication, row.id)).status, 403)
  assert.deepEqual(await list(), { ok: true, servers: [row] })
  assert.equal((await write('DELETE', route)).status, 204)
  assert.deepEqual(await list(), { ok: true, servers: [] })
  const next = await publish()
  assert.notEqual(next.id, row.id)
  assert.equal((await write('PUT', route, publication)).status, 404)
  assert.equal((await write('DELETE', route)).status, 404)
  assert.deepEqual(await list(), { ok: true, servers: [next] })
  host.revoke()
  assert.deepEqual(await list(), { ok: true, servers: [] })
  assert.equal((await write('POST', path, publication)).status, 403)
})

test('revoking approval while the host sends a publication prevents it from taking effect', async t => {
  const { host, origin, list } = await fixture(t)
  const body = JSON.stringify(publication)
  const req = request(origin + '/servers', {
    method: 'POST', headers: {
      Expect: '100-continue', Authorization: 'Bearer ' + host.bearer,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)
    }
  })
  req.flushHeaders()
  await once(req, 'continue')
  host.revoke()
  req.end(body)
  const [response] = await once(req, 'response')
  response.resume()
  assert.equal(response.statusCode, 403)
  assert.deepEqual(await list(), { ok: true, servers: [] })
})

test('a valid replacement renews a lease, a bad write does not, and expiry prevents resurrection', async t => {
  const { publish, list, write, advance } = await fixture(t)
  const row = await publish()
  const path = '/servers/' + row.id
  advance(refreshWindowMs - 1)
  const server = { ...details, mapId: 'duel', players: 0, places: 2, spectators: 0 }
  const response = await write('PUT', path, { ...publication, server })
  assert.equal(response.status, 200)
  const updated = { ...row, ...server }
  assert.deepEqual(await response.json(), updated)
  advance(refreshWindowMs - 1)
  assert.equal((await write('PUT', path, { ...publication, server: { ...details, players: 9 } })).status, 400)
  assert.deepEqual(await list(), { ok: true, servers: [updated] })
  advance(1)
  assert.equal((await write('PUT', path, publication)).status, 404)
  assert.deepEqual(await list(), { ok: true, servers: [] })
  assert.notEqual((await publish()).id, row.id)
})

test('reject private fields, arbitrary strings, invalid counts and unsupported selections', async t => {
  const { write, list, origin } = await fixture(t)
  for (const patch of [
    { gameId: 'unknown' }, { mapId: 'race' }, { modeId: 'other' }, { modeId: null },
    { mapId: 'duel', places: 2, modeId: 'pairs' }, { version: '1.2.4' }, { places: 9 },
    { mapId: 'duel', places: 1, players: 1 }, { players: 9 }, { players: -1 }, { players: 2.5 },
    { spectators: 65 }, { spectators: -1 }, { spectators: '3' }, { accountsOnly: 0 },
    { password: 'private' }, { name: 'ABCDEFGH' }, { id: 'my-host' }, { code: 'ABCDEFGH' },
    { ping: 8 }, { ip: '192.0.2.1' }, { url: 'https://example.invalid' }, { roster: [] },
    { hostId: 'private' }, { token: 'private' }, { players: [{ name: 'private' }] }
  ]) {
    const response = await write('POST', '/servers', { ...publication, server: { ...details, ...patch } })
    assert.equal(response.status, 400, JSON.stringify(patch))
    assert.equal(await response.text(), '')
  }
  const revision = 'b'.repeat(64)
  assert.equal((await write('POST', '/servers', { ...publication, revision })).status, 409)
  assert.deepEqual(await listServers(origin, { ...catalog, revision }, filter), { ok: false, reason: 'incompatible' })
  assert.deepEqual(await list(), { ok: true, servers: [] })
})

const app = 'http://127.0.0.1:4200'
const query = '/servers?gameId=example'

test('browser reads require a canonical HTTP loopback origin with a fixed port', async t => {
  for (const value of [
    '', '*', 'null', 'https://127.0.0.1:4200', 'http://localhost:4200', 'http://[::1]:4200',
    'http://127.1:4200', 'http://127.0.0.2:4200', 'http://0.0.0.0:4200', 'http://example.invalid:4200',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:80', 'http://127.0.0.1:04200',
    'http://127.0.0.1:65536', 'http://user@127.0.0.1:4200', app + '/', app + '?x', app + '#x', app + ' '
  ]) await assert.rejects(fixture(t, value), /Invalid directory read origin/)
  const { origin } = await fixture(t)
  const response = await fetch(origin + query, { headers: { Origin: app } })
  assert.equal(response.status, 403)
  assert.equal(response.headers.has('access-control-allow-origin'), false)
})

test('only the configured app can read public rows across origins without credentials', async t => {
  const { origin, publish, reserve, approve, host } = await fixture(t, app)
  const row = await publish()
  assert(reserve(approve().signal, publication))
  const response = await fetch(origin + query, { headers: { Origin: app, 'Sec-Fetch-Site': 'same-site' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), app)
  assert.equal(response.headers.get('vary'), 'Origin')
  assert.equal(response.headers.has('access-control-allow-credentials'), false)
  assert.deepEqual(await response.json(), { revision: catalog.revision, servers: [row] })
  for (const localOrigin of [undefined, origin]) {
    const local = await fetch(origin + query, { headers: localOrigin ? { Origin: localOrigin } : undefined })
    assert.equal(local.status, 200)
    assert.equal(local.headers.get('vary'), 'Origin')
    assert.equal(local.headers.has('access-control-allow-origin'), false)
  }
  const rejected: HeadersInit[] = [
    { Origin: 'http://127.0.0.1:4201' }, { Origin: 'null' }, { Origin: app + '/' }, { Origin: app + ', ' + app },
    { Origin: app, 'Sec-Fetch-Site': 'cross-site' }, { Origin: app, Cookie: 'sample=private' },
    { Origin: app, Authorization: 'Bearer ' + host.bearer }
  ]
  for (const headers of rejected) {
    const denied = await fetch(origin + query, { headers })
    assert(!denied.ok)
    assert.equal(denied.headers.has('access-control-allow-origin'), false)
    assert.equal(await denied.text(), '')
  }
  const invalid = await fetch(origin + '/catalog.json', { headers: { Origin: app } })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.headers.has('access-control-allow-origin'), false)
})

test('the browser read origin grants no preflight or write access even with an approved bearer', async t => {
  const { origin, publish, host, list } = await fixture(t, app)
  const row = await publish()
  const preflight = await fetch(origin + query, {
    method: 'OPTIONS', headers: { Origin: app, 'Access-Control-Request-Method': 'GET' }
  })
  assert.equal(preflight.status, 403)
  assert.equal(preflight.headers.has('access-control-allow-origin'), false)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const path = method === 'POST' ? '/servers' : '/servers/' + row.id
    const response = await fetch(origin + path, {
      method, headers: { Origin: app, Authorization: 'Bearer ' + host.bearer, 'Content-Type': 'application/json' },
      body: method === 'POST' || method === 'PUT' ? JSON.stringify(publication) : undefined
    })
    assert.equal(response.status, 403)
    assert.equal(response.headers.has('access-control-allow-origin'), false)
    assert.equal(response.headers.has('access-control-allow-methods'), false)
  }
  assert.deepEqual(await list(), { ok: true, servers: [row] })
})

test('loopback HTTP limits routes, origins, request size and capacity', async t => {
  const { origin, open, reserve, write, publish, approve, list, advance } = await fixture(t)
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  for (const path of ['/servers', '/servers?gameId=example&gameId=other', '/servers?gameId=example&code=x',
    '/catalog.json', '/join', '/ws', '/games/example.js']) {
    assert.equal((await fetch(origin + path)).status, 400)
  }
  assert.equal((await fetch(origin + '/servers?gameId=example', {
    headers: { Origin: 'https://example.invalid' }
  })).status, 403)
  assert.equal((await write('POST', '/servers', 'x'.repeat(1024))).status, 413)
  const lease = reserve(approve().signal, publication)
  assert(lease)
  const rows = []
  for (let i = 1; i < serverLimit; i++) rows.push(await publish(approve()))
  assert.deepEqual(await list(), { ok: true, servers: rows })
  assert.equal(open(approve().signal, publication), undefined)
  assert.equal((await write('POST', '/servers', publication)).status, 429)
  assert(lease.renew(publication))
  assert.deepEqual(await list(), { ok: true, servers: [lease.current(), ...rows] })
  advance(refreshWindowMs)
  await publish()
  assert.deepEqual(await list('example', 'pairs'), { ok: true, servers: [] })
})

test('closing twice interrupts an unfinished request and leaves the directory unreachable', async t => {
  const { origin, close, list } = await fixture(t)
  const { port, host } = new URL(origin)
  const socket = connect(Number(port), '127.0.0.1')
  t.after(() => { socket.destroy() })
  await once(socket, 'connect')
  socket.write('GET /servers?gameId=example HTTP/1.1\r\nHost: ' + host + '\r\n')
  // Windows may reset a socket that still has unread data when the server closes it.
  const stopped = new Promise<void>((resolve, reject) => {
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') reject(error)
    })
    socket.once('close', () => resolve())
  })
  await Promise.all([close(), close(), stopped])
  assert.deepEqual(await list(), { ok: false, reason: 'unreachable' })
})

test('the viewer rejects invalid, off-filter, oversized, duplicate or private responses', async t => {
  const { publish } = await fixture(t)
  const row = await publish()
  const { revision } = catalog
  let status = 200
  let body: unknown
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const invalid = { ok: false, reason: 'invalid' }
  for (body of [
    null, {}, { revision, servers: [], code: 'private' }, { revision, servers: [row, row] },
    { revision, servers: Array(serverLimit + 1).fill(row) }, { revision, servers: ['x'.repeat(32768)] },
    ...[{ id: 'url' }, { name: 'private' }, { ping: 40 }, { code: 'private' }, { places: 0 },
      { gameId: 'other', mapId: 'race' }].map(patch => ({ revision, servers: [{ ...row, ...patch }] }))
  ]) assert.deepEqual(await listServers(origin, catalog, filter), invalid)
  body = { revision, servers: [row] }
  assert.deepEqual(await listServers(origin, catalog, { ...filter, modeId: 'pairs' }), invalid)
  assert.deepEqual(await listServers(origin, catalog, { gameId: 'unknown' }), invalid)
  assert.deepEqual(await listServers(origin + '/other', catalog, filter), invalid)
  assert.deepEqual(await listServers(origin, catalog, filter, AbortSignal.abort()), { ok: false, reason: 'cancelled' })
  status = 429
  assert.deepEqual(await listServers(origin, catalog, filter), { ok: false, reason: 'busy' })
})
