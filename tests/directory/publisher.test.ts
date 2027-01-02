import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import type { Access } from '../../relay/admission/service'
import { publisherDirectory } from '../../relay/directory/publisher'
import { listenDirectory, refreshWindowMs } from '../../relay/directory/service'
import { createHosting } from '../../relay/hosting/service'
import { handshakeMs } from '../../relay/wire'
import type { Publication } from '../../shared/directory'
import { listServers } from '../../web/network/directory'
import { catalog, play } from '../rooms/support'
import { dedicated } from '../rooms/visitors'

const initial: Publication = {
  public: true, revision: catalog.revision, server: {
    gameId: 'example', mapId: 'solo', version: '1', players: 1, places: 8, space: 7, spectators: 0,
    password: false, accountsOnly: false
  }
}

async function setup(t: TestContext, publishers?: boolean) {
  const approval = new AbortController()
  const owner = new AbortController()
  const key = randomBytes(32).toString('base64url')
  const shutdown = new AbortController()
  let elapsed = 0
  const service = await listenDirectory({
    catalog, publishers, now: () => elapsed, approve: token => token === key ? approval.signal : undefined
  })
  t.after(service.close)
  t.after(() => shutdown.abort())
  const { origin } = service
  const directory = publisherDirectory({ catalog, origin, credential: () => key })
  function connect() { return directory.connect(owner.signal, initial, shutdown.signal) }
  async function rows() {
    const answer = await listServers(origin, catalog, { gameId: 'example' })
    assert(answer.ok)
    return answer.servers
  }
  return { connect, rows, origin, key, owner, shutdown, approval, service, tick(ms: number) { elapsed += ms } }
}

test('links require explicit configuration, a known approval and a compatible release', async t => {
  assert(!await (await setup(t)).connect())
  const { origin, key, owner, shutdown, rows } = await setup(t, true)
  const credential = () => key
  for (const address of [origin + '/', origin + '/servers', 'http://localhost:5000', 'http://127.0.0.1']) {
    assert.throws(() => publisherDirectory({ origin: address, catalog, credential }))
  }
  const other = { ...catalog, revision: 't'.repeat(64) }
  const mismatch = publisherDirectory({ origin, catalog: other, credential })
  assert(!await mismatch.connect(owner.signal, { ...initial, revision: other.revision }, shutdown.signal))
  const invalid = publisherDirectory({ origin, catalog, credential: () => randomBytes(32).toString('base64url') })
  assert(!await invalid.connect(owner.signal, initial, shutdown.signal))
  assert.deepEqual(await rows(), [])
})

test('only the operator can publish and every update has to match the release', async t => {
  const { origin, key, rows } = await setup(t, true)
  const address = origin.replace('http:', 'ws:') + '/publication'
  const headers = { Authorization: 'Bearer ' + key }
  const browser = new WebSocket(address, { headers, origin })
  t.after(() => browser.terminate())
  await assert.rejects(once(browser, 'open'))
  const ws = new WebSocket(address, { headers })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  for (const step of ['reserve', 'publish']) {
    const reply = once(ws, 'message', { signal: AbortSignal.timeout(4000) })
    ws.send(JSON.stringify(initial))
    await reply
    assert.equal((await rows()).length, step === 'reserve' ? 0 : 1)
  }
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(4000) })
  ws.send(JSON.stringify({ ...initial, revision: 't'.repeat(64) }))
  await closed
  assert.deepEqual(await rows(), [])
})

test('a remote reservation is hidden and shares the same approval, lease and expiry as a local one', async t => {
  const { connect, rows, tick, service, approval } = await setup(t, true)
  const lease = await connect()
  assert(lease)
  assert(!lease.current())
  assert(!service.reserve(approval.signal, initial))
  assert(!await connect())
  assert.deepEqual(await rows(), [])
  const extra = { ...initial, server: { ...initial.server, nickname: 'Private' } }
  assert(!await lease.announce(extra))
  assert.deepEqual(await rows(), [])
  tick(refreshWindowMs - 1)
  const update = { ...initial, server: { ...initial.server, password: true } }
  const accepted = lease.announce(update)
  update.server.password = false
  assert(await accepted)
  const row = lease.current()!
  assert(row.password)
  assert.deepEqual(await rows(), [row])
  row.password = false
  assert(lease.current()?.password)
  tick(refreshWindowMs - 1)
  assert(!await lease.announce(extra))
  assert.equal((await rows()).length, 1)
  const ended = once(lease.signal, 'abort', { signal: AbortSignal.timeout(4000) })
  tick(1)
  assert.deepEqual(await rows(), [])
  await ended
  assert(!lease.current())
  const next = service.open(approval.signal, initial)
  assert(next && next.id !== lease.id)
  lease.close()
  assert.deepEqual(await rows(), [next.current()])
})

test('a busy directory keeps the last confirmed row without extending its lease', async t => {
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const { connect, tick, rows } = await setup(t, true)
  const lease = await connect()
  assert(lease)
  for (let i = 0; i < 8; i++) assert(await lease.announce(initial))
  const confirmed = lease.current()
  assert(confirmed)
  tick(refreshWindowMs - 1)
  assert(!await lease.announce({ ...initial, server: { ...initial.server, password: true } }))
  assert(!lease.signal.aborted)
  assert.deepEqual(lease.current(), confirmed)
  assert.deepEqual(await rows(), [confirmed])
  const ended = once(lease.signal, 'abort', { signal: AbortSignal.timeout(4000) })
  tick(1)
  assert.deepEqual(await rows(), [])
  await ended
})

test('sixteen publication links leave the directory available to readers', async t => {
  const approvals = new Map<string, AbortSignal>()
  const service = await listenDirectory({ catalog, publishers: true, approve: key => approvals.get(key) })
  t.after(service.close)
  const { origin } = service
  async function connect() {
    const key = randomBytes(32).toString('base64url')
    const owner = new AbortController()
    t.after(() => owner.abort())
    approvals.set(key, owner.signal)
    const directory = publisherDirectory({ catalog, origin, credential: () => key })
    return directory.connect(owner.signal, initial, owner.signal)
  }
  const first = await connect()
  assert(first)
  for (let i = 1; i < 16; i++) assert(await connect())
  assert(!await connect())
  assert(await first.announce(initial))
  const answer = await listServers(origin, catalog, { gameId: 'example' })
  assert(answer.ok)
  assert.deepEqual(answer.servers, [first.current()])
})

async function pending(t: TestContext, rotation = false) {
  const service = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(service, 'listening')
  t.after(async () => {
    for (const ws of service.clients) ws.terminate()
    await new Promise<void>(resolve => service.close(() => resolve()))
  })
  const address = service.address()
  assert(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const directory = publisherDirectory({ catalog, origin, credential: () => randomBytes(32).toString('base64url') })
  const hosting = createHosting({ catalog, directory })
  t.after(hosting.close)
  const room = await dedicated(t)
  if (rotation) {
    room.owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
    await room.owner.state()
  }
  const owner = new AbortController()
  const connection = once(service, 'connection', { signal: AbortSignal.timeout(4000) })
  const access: Access = { accountsOnly: false, password: 'testing' }
  const attempt = hosting.publish(owner.signal, room.offer()!, access)
  const [ws] = await connection as [WebSocket]
  const [data] = await once(ws, 'message', { signal: AbortSignal.timeout(4000) })
  const snapshot = JSON.parse(data.toString())
  assert.deepEqual(snapshot, { public: true, revision: catalog.revision,
    server: { ...room.offer()!.current(), accountsOnly: false, password: true } })
  return { ws, room, hosting, owner, attempt, access }
}

test('owner cancellation and service shutdown settle pending reservations without changing the party', async t => {
  for (const why of ['cancel', 'shutdown', 'release']) {
    const { ws, room, hosting, owner, attempt } = await pending(t)
    const closed = once(ws, 'close', { signal: AbortSignal.timeout(4000) })
    if (why === 'cancel') owner.abort()
    if (why === 'shutdown') hosting.close()
    if (why === 'release') ws.send(JSON.stringify({ id: 'a'.repeat(32), revision: 'x'.repeat(64) }))
    assert(!await attempt)
    await closed
    assert(room.offer())
    assert.deepEqual(await room.owner.drain(), [])
  }
})

test('access is fixed before reservation and a busy first update waits for confirmation', async t => {
  const { ws, owner, attempt, access } = await pending(t)
  delete access.password
  access.accountsOnly = true
  const frame = once(ws, 'message', { signal: AbortSignal.timeout(4000) })
  const id = 'a'.repeat(32)
  ws.send(JSON.stringify({ id, revision: catalog.revision }))
  const [data] = await frame
  const snapshot = JSON.parse(data.toString())
  assert.equal(snapshot.server.password, true)
  assert.equal(snapshot.server.accountsOnly, false)
  const retry = once(ws, 'message', { signal: AbortSignal.timeout(4000) })
  ws.send('busy')
  const [next] = await retry
  assert.deepEqual(JSON.parse(next.toString()), snapshot)
  ws.send('ok')
  const host = await attempt
  assert.equal(host?.id, id)
  owner.abort()
  assert(host?.signal.aborted)
})

test('a late first confirmation or cancellation during a busy retry closes the dedicated room', async t => {
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (const reason of ['late', 'cancel']) {
    const { ws, room, owner, attempt } = await pending(t)
    const update = once(ws, 'message', { signal: AbortSignal.timeout(4000) })
    const id = 'a'.repeat(32)
    ws.send(JSON.stringify({ id, revision: catalog.revision }))
    await update
    assert.equal((await room.owner.state('lobby')).publicServer?.id, id)
    const closed = once(room.owner.socket, 'close', { signal: AbortSignal.timeout(4000) })
    if (reason === 'late') {
      now += handshakeMs
      ws.send('ok')
    } else {
      const read = once(ws, 'pong', { signal: AbortSignal.timeout(4000) })
      ws.send('busy')
      ws.ping()
      await read
      owner.abort()
    }
    assert(!await attempt)
    await closed
    assert(!room.offer())
  }
})

test('a rotation during an update retries with the new map and a late reply cannot revive the lease', async t => {
  const { ws, room, hosting, attempt } = await pending(t, true)
  const frame = () => once(ws, 'message', { signal: AbortSignal.timeout(4000) })
  const frames: Publication[] = []
  ws.on('message', data => frames.push(JSON.parse(data.toString())))
  async function reply(text: string) {
    const read = once(ws, 'pong', { signal: AbortSignal.timeout(4000) })
    ws.send(text)
    ws.ping()
    await read
  }
  const opening = frame()
  ws.send(JSON.stringify({ id: 'a'.repeat(32), revision: catalog.revision }))
  await opening
  ws.send('ok')
  const host = await attempt
  assert(host)
  await room.owner.state('lobby')
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const pendingUpdate = frame()
  const first = host.refresh()!
  await pendingUpdate
  await play([room.owner])
  room.games[0].output.finish({})
  await room.owner.state('lobby')
  assert.deepEqual(hosting.inspect(first), { ok: false, reason: 'changed' })
  await reply('busy')
  now += 999
  assert.deepEqual(host.refresh(), first)
  hosting.check()
  now++
  const retry = frame()
  hosting.check()
  await retry
  assert.deepEqual(frames.map(item => item.server.mapId), ['solo', 'solo', 'coop'])
  await reply('ok')
  const next = frame()
  now += refreshWindowMs - 1_000
  hosting.check()
  await next
  const ended = once(host.signal, 'abort', { signal: AbortSignal.timeout(4000) })
  now += 1_000
  ws.send('ok')
  await ended
  assert(!host.refresh())
  assert(!hosting.lifetime(first.id))
})
