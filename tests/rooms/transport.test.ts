import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { createSharing } from '../../desktop/src/sharing.ts'
import { allowedHost, link, roundTripEstimator } from '../../server/room/transport.ts'
import { attachRooms } from '../../server/rooms.ts'
import { advanceDelay, controlLimit, inputLimit, matchHeader, packet, revisionChanged } from '../../shared/protocol.ts'
import { catalog, Client, lobby, play, service, state } from './support.ts'

test('an isolated stall cannot inflate later shot latency, but a sustained path change is reflected', () => {
  const sample = roundTripEstimator()
  assert.equal(sample(24), 24)
  assert.equal(sample(32), 26)
  assert.equal(sample(2700), 26)
  assert.equal(sample(22), 25)
  assert.equal(sample(175), 25)
  assert.equal(sample(180), 175)
  assert.equal(sample(24), 24)
  const lateFirstProbe = roundTripEstimator()
  assert.equal(lateFirstProbe(1800), 1800)
  assert.equal(lateFirstProbe(0), 0)
})

test('the socket accepts same-host HTTP and HTTPS and rejects foreign and opaque origins', async t => {
  const { connect, host } = await service(t)
  await connect(`http://${host}`)
  await connect(`https://${host}`)
  for (const origin of ['null', 'https://other.invalid', 'http://127.0.0.1', `ftp://${host}`, `http://${host}/`]) {
    await assert.rejects(connect(origin))
  }
})

test('a seated LAN guest keeps the socket but needs the listener back for the next launch', async t => {
  const { leader, server, rooms, code, games } = await lobby(t, 1)
  const address = server.address()
  assert(address && typeof address === 'object')
  server.on('request', (_, response) => response.end('frame'))
  const sharing = createSharing('127.0.0.1', 0, () => address.port, ({ port }) => {
    assert.ok(rooms.setupSharing({ type: 'sharing-port', port }))
  })
  const { port } = await sharing.set(true)
  assert.ok(port)
  const origin = 'http://127.0.0.1:' + port
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws?revision=' + encodeURIComponent(catalog.revision), { origin })
  const guest = new Client(socket)
  const clients = [leader, guest]
  const frame = async () => (await fetch(origin + '/play/example/solo/', { headers: { Connection: 'close' } })).text()
  try {
    await once(socket, 'open')
    guest.send({ type: 'join', name: 'Jo', code })
    await state(clients, 'lobby')
    assert.equal(await frame(), 'frame')
    await sharing.set(false)
    server.closeIdleConnections()
    await assert.rejects(frame, /fetch failed/)
    leader.send({ type: 'launch' })
    const refusal = await leader.next()
    assert(!(refusal instanceof Uint8Array) && refusal.type === 'error')
    assert.match(refusal.message, /Open to your network/)
    assert.equal(games.length, 0)
    assert.deepEqual(await guest.drain(), [], 'the guest never entered loading')
    assert.equal((await sharing.set(true)).port, port)
    assert.equal(await frame(), 'frame')
    leader.send({ type: 'queue-add', gameId: 'example', mapId: 'solo', position: 'end' })
    await state(clients, 'lobby')
    leader.send({ type: 'auto-next', enabled: true })
    await state(clients, 'lobby')
    await play(clients)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    games[0].output.finish({})
    assert.ok((await state(clients, 'lobby')).advanceAt)
    // Sharing can stop after the countdown has already started.
    await sharing.set(false)
    t.mock.timers.tick(advanceDelay)
    t.mock.timers.reset()
    const stopped = await state(clients, 'lobby')
    assert.equal(stopped.advanceAt, undefined)
    assert.match(stopped.note, /Open to your network/)
    await leader.rejected({ type: 'launch' })
    assert.equal((await sharing.set(true)).port, port)
    leader.send({ type: 'queue-add', gameId: 'example', mapId: 'solo', position: 'end' })
    await state(clients, 'lobby')
    await play(clients)
    await sharing.set(false)
    games[1].output.finish({})
    const paused = await state(clients, 'lobby')
    assert.equal(paused.advanceAt, undefined, 'no countdown without a listener')
    assert.match(paused.note, /Open to your network/)
    await leader.rejected({ type: 'launch' })
    leader.send({ type: 'select', gameId: 'example', mapId: 'duel' })
    assert.equal((await state(clients, 'lobby')).note, '', 'that was about the round before')
    leader.send({ type: 'select', gameId: 'example', mapId: 'solo' })
    await state(clients, 'lobby')
    guest.send({ type: 'seat', seated: false })
    assert.deepEqual((await state(clients, 'lobby')).seats, [leader.id])
    leader.send({ type: 'launch' })
    const solo = (await state(clients, 'loading')).match!
    assert.deepEqual(solo.players.map(player => player.id), [leader.id])
    leader.send({ type: 'ready', matchId: solo.id })
    await state(clients, 'loading')
    await state(clients, 'playing')
    leader.send({ type: 'return' })
    await state(clients, 'lobby')
    guest.send({ type: 'seat', seated: true })
    await state(clients, 'lobby')
    await leader.rejected({ type: 'launch' })
    guest.send({ type: 'leave' })
    await leader.state('lobby')
    await play([leader])
  } finally {
    socket.terminate()
    await sharing.set(false)
  }
})

test('only IP literals, localhost and explicitly named hosts can serve the site', () => {
  for (const host of ['127.0.0.1', '192.168.10.3:4200', 'LOCALHOST', 'localhost:80', '[::1]', '[2001:db8::1]:65535']) {
    assert(allowedHost(host), host)
  }
  for (const host of [undefined, '', '127.1', '127.0.0.1:', '[127.0.0.1]', '::1', '[:::]', 'localhost:0',
    'localhost:65536', 'localhost.', 'localhost/path', 'user@localhost', 'other.local', 'play.invalid',
    'play.invalid:4200', 'localhost.invalid', 'localhost,other.invalid', '127.0.0.1%00']) {
    assert(!allowedHost(host), host)
  }
  const allowed = ['Play.Invalid', 'game.local']
  assert(allowedHost('play.invalid:443', allowed))
  assert(allowedHost('GAME.LOCAL', allowed))
  assert(!allowedHost('sub.play.invalid', allowed))
  assert(!allowedHost('play.invalid', ['*.invalid', 'play.invalid:443']))
})

test('socket upgrades require an expected host even if Origin matches or is absent', async t => {
  const { connect } = await service(t, undefined, (server, catalog, source) =>
    attachRooms(server, catalog, source, ['play.invalid']))
  await connect('https://play.invalid', undefined, 'PLAY.invalid:443')
  await connect('http://play.invalid:4200', undefined, 'play.invalid:4200')
  await assert.rejects(connect('https://other.invalid', undefined, 'other.invalid'))
  await assert.rejects(connect(undefined, undefined, 'other.invalid'))
  await assert.rejects(connect('https://play.invalid', undefined, 'play.invalid:4200'))
})

test('stale shells cannot create a party and get an actionable revision failure', async t => {
  const { connect, url } = await service(t)
  for (const suffix of ['', '?revision=older']) {
    const socket = new WebSocket(url + suffix)
    const [code, reason] = await once(socket, 'close', { signal: AbortSignal.timeout(3000) })
    assert.equal(code, 4001)
    assert.equal(reason.toString(), revisionChanged)
  }
  const client = await connect()
  client.send({ type: 'create', name: 'Correct' })
  await client.state('lobby')
})

test('bad text, binary frames, private flags and invalid names stay outside the room', async t => {
  const { connect } = await service(t)
  const client = await connect()
  for (const raw of [
    '{', 'null', '[]', '{}', '{"type":"state"}', '{"type":"create","name":4}', '{"type":"join","code":7}',
    '{"type":"setting","scope":"local","id":"abc","value":2}', '{"type":"resume","token":"1234"}',
    '{"type":"setting","scope":"player","id":"abc","value":1e999}', Buffer.from('{"type":"create","name":"Binary"}'),
    '{"type":"create","settings":[],"name":"Bad"}', '{"type":"create","name":"X","mapId":4}'
  ]) await client.rejected(raw)
  for (const name of ['', ' ', '\u200b', 'X\u202e', 'X\u0000', 'a'.repeat(25), '\ud800']) {
    assert.equal(await client.rejected({ type: 'create', name }), 'bad-name')
  }
  const name = '🌱'.repeat(24)
  client.socket.send(JSON.stringify({ type: 'create', name, hostId: 'impostor', scores: { me: 8 } }))
  const room = await client.state('lobby')
  assert.equal(room.players[0].name, name)
  assert.equal(room.hostId, client.id)
  assert.deepEqual(room.scores, {})
})

test('message limits count UTF-8 bytes and the 16-byte binary match header separately', async t => {
  const { leader, clients, connect, games } = await lobby(t, 1)
  const id = await play(clients)
  const bytes = new Uint8Array(inputLimit).fill(222)
  leader.socket.send(packet(matchHeader(id), bytes))
  await leader.drain()
  assert.deepEqual(games[0].inputs[0].payload, bytes)
  for (const frame of ['é'.repeat(controlLimit / 2 + 20), packet(matchHeader(id), new Uint8Array(inputLimit + 1))]) {
    const { socket } = await connect()
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) })
    socket.send(frame)
    assert.equal((await closed)[0], 1009)
  }
  leader.data(id, 4)
  await leader.drain()
  assert.equal(games[0].inputs.length, 2)
})

test('control floods disconnect the sender without a ghost seat', async t => {
  const { clients, leader, code } = await lobby(t)
  const guest = clients[1]
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const closed = once(guest.socket, 'close', { signal: AbortSignal.timeout(3000) })
  for (let i = 0; i < 80; i++) guest.send({ type: 'ready', matchId: 'stale' })
  assert.equal((await closed)[0], 1008)
  const room = await leader.state('lobby')
  assert.equal(room.code, code)
  assert.deepEqual(room.players.map(p => p.id), [leader.id])
  assert.deepEqual(room.disconnected, [])
})

test('game rate limits refill independently and a short burst cannot evict other players', async t => {
  const { leader, clients, games } = await lobby(t)
  const guest = clients[1]
  const id = await play(clients)
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 80; i++) guest.data(id, i)
  await guest.drain()
  assert.equal(games[0].inputs.length, 60)
  leader.data(id, 99)
  await leader.drain()
  assert.equal(games[0].inputs.at(-1)?.id, leader.id)
  now += 1000
  guest.data(id, 100)
  await guest.drain()
  assert.equal(games[0].inputs.length, 62)
})

test('six seconds of queued inputs stay within the seat grace while worker admission stays bounded', async t => {
  const { leader, clients, games } = await lobby(t)
  const id = await play(clients)
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 6 * 90; i++) leader.data(id, i)
  assert.deepEqual(await leader.drain(), [])
  assert.equal(games[0].inputs.length, 60)
  now += 100
  leader.data(id, 241, 1)
  await leader.drain()
  assert.deepEqual([...games[0].inputs.at(-1)!.payload], [241, 1])
  assert(!games[0].disposed)
  assert.deepEqual(games[0].events, [])
})

test('malformed binary requests that generate replies count against the control budget', async t => {
  const { connect } = await service(t)
  const { socket } = await connect()
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) })
  for (let i = 0; i < 80; i++) socket.send(Uint8Array.of(0))
  assert.equal((await closed)[0], 1008)
})

test('a backed-up socket drops stale snapshots before room state and closes on unbounded backlog', () => {
  const sent: unknown[] = []
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, terminated: false,
    send(message: unknown) { sent.push(message) },
    ping() {},
    terminate() { this.terminated = true }
  })
  const peer = link(socket as unknown as WebSocket)
  try {
    peer.write(Uint8Array.of(1))
    socket.bufferedAmount = 64 * 1024
    peer.write(Uint8Array.of(2))
    peer.write({ type: 'error', code: 'other', message: 'A control' })
    socket.bufferedAmount = 0
    peer.write(Uint8Array.of(3))
    assert.deepEqual(sent, [Uint8Array.of(1), '{"type":"error","code":"other","message":"A control"}', Uint8Array.of(3)])
    socket.bufferedAmount = 1024 * 1024
    peer.write(Uint8Array.of(4))
    assert(socket.terminated)
  } finally { socket.emit('close') }
})
