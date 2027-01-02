import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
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

async function fixture(t: TestContext) {
  const approvals = new Map<string, AbortController>()
  function approve() {
    const bearer = randomBytes(32).toString('base64url')
    const controller = new AbortController()
    approvals.set(bearer, controller)
    return { bearer, revoke: () => controller.abort() }
  }
  let time = 0
  const { origin, close } = await listenDirectory({
    catalog, approve: bearer => approvals.get(bearer)?.signal, now: () => time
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
  return { origin, close, approve, host, write, publish, list, advance(ms: number) { time += ms } }
}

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

test('loopback HTTP limits routes, origins, request size and capacity', async t => {
  const { origin, write, publish, approve, list, advance } = await fixture(t)
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  for (const path of ['/servers', '/servers?gameId=example&gameId=other', '/servers?gameId=example&code=x',
    '/catalog.json', '/join', '/ws', '/games/example.js']) {
    assert.equal((await fetch(origin + path)).status, 400)
  }
  assert.equal((await fetch(origin + '/servers?gameId=example', {
    headers: { Origin: 'https://example.invalid' }
  })).status, 403)
  assert.equal((await write('POST', '/servers', 'x'.repeat(1024))).status, 413)
  const rows = []
  for (let i = 0; i < serverLimit; i++) rows.push(await publish(approve()))
  assert.deepEqual(await list(), { ok: true, servers: rows })
  assert.equal((await write('POST', '/servers', publication)).status, 429)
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
