import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { attachRooms } from '../../server/rooms.ts'
import type { Command, Event, Room } from '../../shared/protocol.ts'

interface Peer {
  socket: WebSocket
  id: string
  send(command: Command): void
  next(): Promise<Event>
  drain(): Promise<Event[]>
}

async function service(t: TestContext) {
  const server = createServer()
  attachRooms(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const host = `127.0.0.1:${address.port}`
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  async function connect(origin?: string): Promise<Peer> {
    const socket = new WebSocket(`ws://${host}/ws`, { origin })
    sockets.push(socket)
    const events: Event[] = []
    socket.on('message', raw => events.push(JSON.parse(raw.toString())))
    await once(socket, 'open')
    return {
      socket,
      id: '',
      send(command: Command) { socket.send(JSON.stringify(command)) },
      async next() {
        if (!events.length) await once(socket, 'message', { signal: AbortSignal.timeout(5000) })
        return events.shift()!
      },
      // The pong follows all responses to earlier commands on this connection.
      async drain() {
        const pong = once(socket, 'pong', { signal: AbortSignal.timeout(5000) })
        socket.ping()
        await pong
        return events.splice(0)
      },
    }
  }
  return { connect, host }
}

async function state(players: Peer[], phase: Room['phase']) {
  const rooms = await Promise.all(players.map(async player => {
    const event = await player.next()
    assert.equal(event.type, 'state')
    assert.equal(event.room.phase, phase)
    assert(event.selfId && event.room.players.some(p => p.id === event.selfId))
    if (player.id) assert.equal(event.selfId, player.id)
    player.id = event.selfId
    return event.room
  }))
  for (const room of rooms) assert.deepEqual(room, rooms[0])
  assert.deepEqual(rooms[0].players.map(p => p.id).sort(), players.map(p => p.id).sort())
  return rooms[0]
}

async function rejected(player: Peer, command: Command) {
  player.send(command)
  const event = await player.next()
  assert.equal(event.type, 'error')
  assert(event.message)
}

async function lobby(t: TestContext, size = 2) {
  const { connect } = await service(t)
  const host = await connect()
  host.send({ type: 'create', name: '  Host  ' })
  const players = [host]
  const room = await state(players, 'lobby')
  assert.equal(room.hostId, host.id)
  assert.equal(room.players[0].name, 'Host')
  assert.equal(room.mode, 'ffa')
  assert.match(room.code, /^[A-Z0-9]{8}$/)
  for (let i = 1; i < size; i++) {
    const guest = await connect()
    guest.send({ type: 'join', name: `Guest ${i}`, code: room.code.toLowerCase() })
    players.push(guest)
    await state(players, 'lobby')
  }
  return { connect, host, players, code: room.code }
}

async function launch(players: Peer[]) {
  players[0].send({ type: 'launch' })
  const room = await state(players, 'loading')
  assert(room.match?.id)
  assert.equal(room.match.hostId, room.hostId)
  assert.equal(room.match.mode, room.mode)
  assert.deepEqual(room.match.players, room.players)
  assert.deepEqual(room.ready, [])
  assert.equal(room.startedAt, null)
  return room.match.id
}

async function start(players: Peer[], matchId: string) {
  const before = Date.now()
  for (const [i, player] of players.entries()) {
    player.send({ type: 'ready', matchId })
    const last = i === players.length - 1
    const room = await state(players, last ? 'playing' : 'loading')
    assert.deepEqual(new Set(room.ready), new Set(players.slice(0, i + 1).map(p => p.id)))
    if (last) assert(room.startedAt && room.startedAt >= before && room.startedAt <= Date.now())
    else assert.equal(room.startedAt, null)
  }
}

test('upgrades allow HTTP and HTTPS on this host and reject foreign origins', async t => {
  const { connect, host } = await service(t)
  await connect(`http://${host}`)
  await connect(`https://${host}`)
  for (const origin of ['null', 'https://other.invalid', 'http://127.0.0.1', `ftp://${host}`]) {
    await assert.rejects(connect(origin))
  }
})

test('invitations isolate parties, cap seating at eight and prevent duplicate membership', async t => {
  const { connect, host, players, code } = await lobby(t, 8)
  const outsider = await connect()
  await rejected(outsider, { type: 'join', name: 'Extra', code: 'missing' })
  await rejected(outsider, { type: 'join', name: 'Extra', code })
  outsider.send({ type: 'create', name: 'New host' })
  const other = await state([outsider], 'lobby')
  assert.notEqual(other.code, code)
  await rejected(host, { type: 'join', name: 'Host', code: other.code })
  await rejected(host, { type: 'create', name: 'Duplicate' })
  await rejected(outsider, { type: 'launch' })
  await launch(players)
  assert.deepEqual(await outsider.drain(), [])
})

test('only the host selects mode and launches, and teams need both colors', async t => {
  const { connect, host, players, code } = await lobby(t)
  const guest = players[1]
  await rejected(guest, { type: 'mode', mode: 'teams' })
  await rejected(guest, { type: 'launch' })
  host.send({ type: 'mode', mode: 'teams' })
  const teams = await state(players, 'lobby')
  assert.equal(teams.mode, 'teams')
  assert.deepEqual(teams.players.map(p => p.team).sort(), ['blue', 'red'])
  const hostTeam = teams.players.find(p => p.id === host.id)!.team!
  guest.send({ type: 'team', team: hostTeam })
  assert((await state(players, 'lobby')).players.every(p => p.team === hostTeam))
  await rejected(host, { type: 'launch' })
  guest.send({ type: 'team', team: hostTeam === 'red' ? 'blue' : 'red' })
  const roster = (await state(players, 'lobby')).players
  const matchId = await launch(players)
  await rejected(await connect(), { type: 'join', code, name: 'Late' })
  await rejected(guest, { type: 'team', team: hostTeam })
  await rejected(host, { type: 'mode', mode: 'ffa' })
  await rejected(guest, { type: 'return' })
  await start(players, matchId)
  host.send({ type: 'return' })
  const returned = await state(players, 'lobby')
  assert.deepEqual(returned.players, roster)
  assert.equal(returned.match, null)
})

test('guests send only to host, host broadcasts only to guests and the server supplies sender', async t => {
  const { host, players } = await lobby(t, 3)
  const [, guest, other] = players
  const matchId = await launch(players)
  guest.send({ type: 'data', matchId, payload: 'early' })
  assert.deepEqual(await guest.drain(), [])
  await start(players, matchId)

  const input = { type: 'data', matchId, payload: { thrust: 1 } }
  guest.socket.send(JSON.stringify({ ...input, sender: other.id }))
  assert.deepEqual(await host.next(), { ...input, sender: guest.id })
  const snapshot = { type: 'data', matchId, payload: [1, 2, 3] } as const
  host.send(snapshot)
  for (const player of [guest, other]) {
    assert.deepEqual(await player.next(), { ...snapshot, sender: host.id })
  }
  assert.deepEqual(await host.drain(), [])
})

test('only host scores count, rematches ignore old messages and return clears the match', async t => {
  const { host, players } = await lobby(t)
  const guest = players[1]
  const matchId = await launch(players)
  await start(players, matchId)
  const scores = { [guest.id]: 1 }
  guest.send({ type: 'update', matchId, scores })
  guest.send({ type: 'finish', matchId, scores })
  assert((await guest.drain()).every(event => event.type === 'error'))
  await rejected(host, { type: 'finish', matchId, scores: { unknown: 1 } })
  host.socket.send(`{"type":"finish","matchId":"${matchId}","scores":{"${guest.id}":1e999}}`)
  assert.equal((await host.next()).type, 'error')
  host.send({ type: 'update', matchId, scores })
  assert.deepEqual((await state(players, 'playing')).scores, scores)
  const final = { [host.id]: 2, [guest.id]: 1 }
  host.send({ type: 'finish', matchId, scores: final })
  assert.deepEqual((await state(players, 'results')).scores, final)

  const rematch = await launch(players)
  assert.notEqual(rematch, matchId)
  guest.send({ type: 'ready', matchId })
  assert.deepEqual(await guest.drain(), [])
  await start(players, rematch)
  host.send({ type: 'data', matchId, payload: 'stale' })
  host.send({ type: 'update', matchId, scores })
  host.send({ type: 'finish', matchId, scores })
  assert.deepEqual(await host.drain(), [])
  host.send({ type: 'finish', matchId: rematch, scores })
  assert.deepEqual((await state(players, 'results')).scores, scores)
  host.send({ type: 'return' })
  const room = await state(players, 'lobby')
  assert.equal(room.match, null)
  assert.deepEqual(room.ready, [])
  assert.deepEqual(room.scores, {})
  assert.equal(room.startedAt, null)
})

test('losing the host during loading promotes a survivor and a mid-game exit aborts the round', async t => {
  const { host, players, code } = await lobby(t, 3)
  await launch(players)
  host.socket.terminate()
  const survivors = players.slice(1)
  const room = await state(survivors, 'lobby')
  assert.equal(room.code, code)
  assert.equal(room.match, null)
  assert(room.note)
  if (survivors[0].id !== room.hostId) survivors.reverse()
  assert.equal(survivors[0].id, room.hostId)
  await start(survivors, await launch(survivors))
  survivors[1].socket.close()
  const remaining = await state([survivors[0]], 'lobby')
  assert.equal(remaining.match, null)
  assert.equal(remaining.hostId, room.hostId)
  assert.equal(remaining.code, code)
})

test('a missing ready message times out the round but keeps the party together', async t => {
  const { host, players } = await lobby(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const matchId = await launch(players)
  host.send({ type: 'ready', matchId })
  await state(players, 'loading')
  host.send({ type: 'ready', matchId })
  assert.deepEqual(await host.drain(), [])
  t.mock.timers.tick(30_000)
  t.mock.timers.reset()
  const room = await state(players, 'lobby')
  assert.equal(room.match, null)
  assert(room.note)
  assert.notEqual(await launch(players), matchId)
})

test('rejects malformed input, invalid names and oversized frames without losing the service', async t => {
  const { connect } = await service(t)
  const peer = await connect()
  const binary = Buffer.from('{"type":"create","name":"Binary"}')
  for (const raw of ['{', 'null', '[]', '{"type":"state"}', '{"type":"join","code":7}', binary]) {
    peer.socket.send(raw)
    assert.equal((await peer.next()).type, 'error')
  }
  await rejected(peer, { type: 'create', name: '  ' })
  await rejected(peer, { type: 'create', name: 'a'.repeat(25) })
  const closed = once(peer.socket, 'close', { signal: AbortSignal.timeout(5000) })
  peer.socket.send('x'.repeat(17 * 1024))
  assert.equal((await closed)[0], 1009)
  const fresh = await connect()
  const name = '🌱'.repeat(24)
  fresh.send({ type: 'create', name })
  assert.equal((await state([fresh], 'lobby')).players[0].name, name)
})

test('a command flood disconnects only the sender', async t => {
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const { host, players, code } = await lobby(t)
  const guest = players[1]
  const closed = once(guest.socket, 'close', { signal: AbortSignal.timeout(5000) })
  for (let i = 0; i < 120; i++) guest.send({ type: 'ready', matchId: 'stale' })
  assert.equal((await closed)[0], 1008)
  assert.equal((await state([host], 'lobby')).code, code)
})

test('data limits use UTF-8 bytes and apply per sender, with a fresh allowance after one second', async t => {
  const { host, players } = await lobby(t)
  const guest = players[1]
  const matchId = await launch(players)
  await start(players, matchId)
  const nested = '['.repeat(100) + '0' + ']'.repeat(100)
  guest.socket.send(`{"type":"data","matchId":"${matchId}","payload":${nested}}`)
  assert.equal((await guest.next()).type, 'error')
  // Two JSON quote bytes plus 8,191 two-byte characters.
  await rejected(guest, { type: 'data', matchId, payload: 'é'.repeat(8191) })
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 61; i++) guest.send({ type: 'data', matchId, payload: i })
  assert.deepEqual(await guest.drain(), [])
  assert.equal((await host.drain()).length, 60)
  host.send({ type: 'data', matchId, payload: 'reply' })
  assert.equal((await guest.next()).type, 'data')
  now += 1001
  guest.send({ type: 'data', matchId, payload: 62 })
  assert.deepEqual(await host.next(), { type: 'data', matchId, sender: guest.id, payload: 62 })
})

test('score updates are capped at two per second without blocking finish', async t => {
  const { host, players } = await lobby(t)
  const matchId = await launch(players)
  await start(players, matchId)
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (const score of [1, 2, 3]) host.send({ type: 'update', matchId, scores: { [host.id]: score } })
  host.send({ type: 'finish', matchId, scores: { [host.id]: 4 } })
  for (const score of [1, 2, 4]) {
    const room = await state(players, score === 4 ? 'results' : 'playing')
    assert.equal(room.scores[host.id], score)
  }
})
