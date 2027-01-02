import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { connect as forward, createServer, type Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { sharingExpired, sharingStopped } from '../../relay/wire.ts'
import type { GuestSlot } from '../../server/rooms.ts'
import { catalog, Client, play, service, state } from '../rooms/support.ts'

const key = () => randomBytes(32).toString('base64url')
const noop = () => {}

async function fixture(t: TestContext) {
  const localKey = key()
  const { connect, rooms, host } = await service(t)
  const desktop = () => connect('http://' + host, catalog.revision, host, localKey)
  const owner = await desktop()
  owner.send({ type: 'create', gameId: 'example', name: 'Owner' })
  const { code } = await owner.state('lobby')
  const share = (ended = noop) => rooms.publish(code, owner.id, localKey, ended)
  return { connect, rooms, host, desktop, owner, code, share, localKey }
}

/** Real outbound sockets with a synthetic operator. Exercises the room boundary independently of TLS. */
async function pipes(t: TestContext) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  t.after(() => {
    for (const ws of server.clients) ws.terminate()
    server.close()
  })
  return async (slot: GuestSlot, resume = false, expect = true) => {
    const incoming = once(server, 'connection')
    const pipe = new WebSocket('ws://127.0.0.1:' + address.port)
    const stream = new Promise<Socket>(resolve => pipe.once('upgrade', response => resolve(response.socket)))
    pipe.on('error', () => pipe.terminate())
    await once(pipe, 'open')
    const [guest] = await incoming
    const client = new Client(guest)
    const seated: string[] = []
    assert.equal(slot.attach(pipe, resume, id => seated.push(id)), expect)
    if (!expect) pipe.terminate()
    return { client, seated, pipe, stream: await stream }
  }
}

test('sharing needs the original marked creator, current captain and authenticated resume', async t => {
  const { owner, code, connect, rooms, host, desktop, share, localKey } = await fixture(t)
  assert(!rooms.publish(code, owner.id, key(), noop))
  assert(!rooms.publish(code, 'someone-else', localKey, noop))
  assert(!rooms.publish('ZZZZZZZZ', owner.id, localKey, noop))
  const other = await desktop()
  other.send({ type: 'join', name: 'Local', code })
  const room = await state([owner, other], 'lobby')
  assert(!JSON.stringify(room).includes(localKey))
  assert(!rooms.publish(code, other.id, localKey, noop))
  const active = share()!
  assert(active.eligible())
  assert(!share())
  const token = owner.token
  owner.socket.terminate()
  assert.deepEqual((await other.state('lobby')).disconnected, [owner.id])
  assert(!active.eligible() && !active.offer(noop))
  for (const client of [await connect(), await connect('http://' + host, catalog.revision, host, key())]) {
    assert.equal(await client.rejected({ type: 'resume', token }), 'other')
  }
  const back = await desktop()
  back.send({ type: 'resume', token })
  await state([back, other], 'lobby')
  assert(active.eligible())
  back.send({ type: 'leave' })
  assert.equal((await other.state('lobby')).hostId, other.id)
  assert(!active.eligible() && !share())
  assert(!rooms.publish(code, other.id, localKey, noop))
})

test('a LAN guest forwarded through loopback cannot publish its own party', async t => {
  const { rooms, host, localKey } = await fixture(t)
  const proxy = createServer(client => {
    const upstream = forward(Number(host.split(':')[1]), '127.0.0.1')
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.pipe(upstream).pipe(client)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => { proxy.close() })
  const addr = proxy.address()
  assert(addr && typeof addr === 'object')
  const forwarded = '127.0.0.1:' + addr.port
  for (const [target, marker] of [[forwarded, undefined], [host, undefined], [forwarded, localKey]] as const) {
    const socket = new WebSocket('ws://' + forwarded + '/ws?revision=' + encodeURIComponent(catalog.revision), {
      origin: 'http://' + target, headers: { Host: target, ...(marker && { 'X-GameLobby-Owner': marker }) }
    })
    t.after(() => socket.terminate())
    const guest = new Client(socket)
    await once(socket, 'open')
    guest.send({ type: 'create', name: 'Forwarded' })
    const room = await guest.state('lobby')
    assert(!rooms.publish(room.code, guest.id, localKey, noop))
    guest.send({ type: 'leave' })
    await once(socket, 'close')
  }
})

test('revoking a pending join preserves the queued reason for ending sharing', async t => {
  const { share, code } = await fixture(t)
  const open = await pipes(t)
  const received = []
  for (const reason of [sharingStopped, sharingExpired]) {
    let revoked = 0
    const active = share()!
    const slot = active.offer(() => { revoked++ })!
    const { client, pipe, stream, seated } = await open(slot)
    const closed = once(client.socket, 'close')
    // Keep the publisher's close frame in the write buffer through revocation.
    stream.cork()
    pipe.close(reason)
    assert(stream.writableLength > 0)
    active.close()
    active.close()
    assert.equal(revoked, 1)
    assert(!active.eligible() && !active.offer(noop))
    client.send({ type: 'join', name: 'Late', code })
    stream.uncork()
    received.push((await closed)[0])
    assert.deepEqual(seated, [])
    await open(slot, false, false)
  }
  assert.deepEqual(received, [sharingStopped, sharingExpired])
})

test('one slot admits only its party, retries a rejected join and reconnects only its own seat', async t => {
  const { owner, code, connect, share } = await fixture(t)
  const pipe = await pipes(t)
  const other = await connect()
  other.send({ type: 'create', name: 'Other' })
  const another = await other.state('lobby')
  const active = share()!
  const slot = active.offer(noop)!
  for (const command of [
    { type: 'create', name: 'New' }, { type: 'join', name: 'Elsewhere', code: another.code },
    { type: 'resume', token: owner.token }, { type: 'join', name: ' ', code }
  ] as const) {
    const { client, seated, pipe: socket } = await pipe(slot)
    const closed = once(socket, 'close')
    await client.rejected(command)
    await closed
    assert.deepEqual(seated, [])
  }
  const first = await pipe(slot)
  await pipe(slot, false, false)
  first.client.send({ type: 'join', name: 'Remote', code })
  await state([owner, first.client], 'lobby')
  assert.deepEqual(first.seated, [first.client.id])
  await pipe(slot, false, false)
  const token = first.client.token
  const direct = await connect()
  await direct.rejected({ type: 'resume', token })
  const second = active.offer(noop)!
  const remote = (await pipe(second)).client
  remote.send({ type: 'join', name: 'Remote two', code })
  await state([owner, first.client, remote], 'lobby')
  for (const wrong of [owner.token, remote.token]) {
    const claim = await pipe(slot, true)
    const closed = once(claim.pipe, 'close')
    await claim.client.rejected({ type: 'resume', token: wrong })
    await closed
    assert.deepEqual(claim.seated, [])
  }
  first.pipe.terminate()
  assert.deepEqual((await state([owner, remote], 'lobby')).disconnected, [first.client.id])
  const back = await pipe(slot, true)
  back.client.send({ type: 'resume', token })
  await state([owner, remote, back.client], 'lobby')
  assert.deepEqual(back.seated, first.seated)
  assert.notEqual(back.client.token, token)
  slot.revoke()
  const survivors = await state([owner, remote], 'lobby')
  assert.deepEqual(survivors.players.map(p => p.id), [owner.id, remote.id])
  await pipe(slot, true, false)
  active.close()
  assert.equal((await owner.state('lobby')).players.length, 1)
})

test('owner departure releases the remote seats before handing over to a LAN guest', async t => {
  const { owner, code, connect, share } = await fixture(t)
  const pipe = await pipes(t)
  let ended = 0, revoked = 0
  const active = share(() => { ended++ })!
  const slot = active.offer(() => { revoked++ })!
  const remote = (await pipe(slot)).client
  remote.send({ type: 'join', name: 'Remote', code })
  await state([owner, remote], 'lobby')
  const lan = await connect()
  lan.send({ type: 'join', name: 'LAN', code })
  await state([owner, remote, lan], 'lobby')
  owner.send({ type: 'leave' })
  const first = await lan.state('lobby')
  assert.equal(first.hostId, owner.id)
  assert.deepEqual(first.players.map(p => p.id), [owner.id, lan.id])
  const next = await lan.state('lobby')
  assert.equal(next.hostId, lan.id)
  assert.equal(next.players.length, 1)
  assert(!active.eligible() && !active.offer(noop))
  assert.equal(ended, 1)
  assert.equal(revoked, 1)
  await pipe(slot, true, false)
})

test('a mid-round removal revokes only the relay slot of the absent player before a reconnect', async t => {
  const { owner, code, share } = await fixture(t)
  const pipe = await pipes(t)
  const active = share()!
  const revoked: string[] = []
  const first = active.offer(() => revoked.push('first'))!
  const second = active.offer(() => revoked.push('second'))!
  const one = await pipe(first)
  one.client.send({ type: 'join', name: 'One', code })
  await state([owner, one.client], 'lobby')
  const two = await pipe(second)
  two.client.send({ type: 'join', name: 'Two', code })
  const all = [owner, one.client, two.client]
  await state(all, 'lobby')
  const id = await play(all)
  one.pipe.terminate()
  const keep = [owner, two.client]
  assert.deepEqual((await state(keep, 'playing')).disconnected, [one.client.id])
  owner.send({ type: 'remove', playerId: one.client.id })
  const room = await state(keep, 'playing')
  assert.equal(room.match?.id, id)
  assert.deepEqual(room.seats, keep.map(client => client.id))
  assert.deepEqual(room.disconnected, [])
  assert.deepEqual(revoked, ['first'])
  await pipe(first, true, false)
  await pipe(first, false, false)
  two.pipe.terminate()
  assert.deepEqual((await owner.state('playing')).disconnected, [two.client.id])
  const back = await pipe(second, true)
  back.client.send({ type: 'resume', token: two.client.token })
  assert.equal((await state([owner, back.client], 'playing')).match?.id, id)
  assert.equal(back.client.id, two.client.id)
  active.close()
})
