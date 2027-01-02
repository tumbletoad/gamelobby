import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { TestContext } from 'node:test'
import { WebSocket } from 'ws'
import type { AuthorityFactory, AuthorityOutput } from '../../sdk/authority.ts'
import type { Catalog, Game, Match, ModeDefinition } from '../../sdk/catalog.ts'
import { attachRooms } from '../../server/rooms.ts'
import type { AuthoritySource } from '../../server/room/host.ts'
import { matchHeader, packet, type Control, type Notice, type Room } from '../../shared/protocol.ts'
import { noticeReader } from '../../web/network/validate.ts'

const sides = [{ id: 'sun', name: 'Sun', color: '#af8112' }, { id: 'sea', name: 'Sea', color: '#1e88ad' }]
const map = {
  id: 'solo', name: 'Solo', image: 'solo.png', format: 'Individual', description: 'Solo map.',
  minPlayers: 1, maxPlayers: 8, bytes: 42, teams: [],
  settings: [{ id: 'mist', kind: 'toggle' as const, label: 'Mist', default: true }]
}
const pairs: ModeDefinition = {
  id: 'pairs', name: 'Pairs', description: 'Pass the baton.', format: 'Two teams', teams: sides,
  settings: [{ id: 'laps', label: 'Laps', kind: 'number', min: 1, max: 5, step: 1, default: 2 }],
  stats: [{ id: 'passes', label: 'Passes' }]
}
const game: Game = {
  protocolVersion: 2, id: 'example', name: 'Example', description: 'Room fixture.', image: 'test.png',
  genre: 'Fixture', version: '1', coreBytes: 120, spectators: true,
  settings: [{ id: 'minutes', label: 'Minutes', kind: 'number', min: 1, max: 10, step: 0.5, default: 3 }],
  playerSettings: [{ id: 'kit', kind: 'choice', label: 'Kit', default: 'plain', options: [
    { value: 'plain', label: 'Plain' }, { value: 'swift', label: 'Swift' }
  ] }],
  localSettings: [{ id: 'local', kind: 'toggle', label: 'Private', default: false }],
  stats: [{ id: 'jumps', label: 'Jumps' }],
  maps: [{ ...map, modeName: 'Classic', modes: [pairs,
    { id: 'dash', name: 'Dash', description: 'A quick race.', format: 'Solo', teams: [], settings: map.settings }
  ] }, { ...map, id: 'sides', teams: sides, minPlayers: 2 },
    { ...map, id: 'bots', teams: sides }, { ...map, id: 'duel', minPlayers: 2, maxPlayers: 2 },
    { ...map, id: 'coop', teams: [sides[0]] },
    { ...map, id: 'four', teams: [...sides,
      { id: 'leaf', name: 'Leaf', color: '#318b36' }, { id: 'ink', name: 'Ink', color: '#442c97' }
    ] }]
}
export const catalog: Catalog = {
  protocolVersion: 2, revision: 'r'.repeat(64),
  games: [game, { ...game, id: 'other', spectators: undefined, settings: [], playerSettings: [], maps: [
    { ...map, id: 'race', modeName: 'Classic', modes: [{ ...pairs, teams: [
      { ...sides[0], id: 'clay', name: 'Clay' }, { ...sides[1], id: 'ice', name: 'Ice' }
    ] }] }
  ] }]
}

export class Client {
  readonly messages: (Notice | Uint8Array)[] = []
  id = ''
  token = ''
  constructor(readonly socket: WebSocket, release = catalog) {
    const read = noticeReader(release)
    socket.on('message', (raw, binary) => {
      if (binary) {
        assert(Buffer.isBuffer(raw))
        this.messages.push(new Uint8Array(raw))
        return
      }
      const notice = read(raw.toString())
      assert(notice, 'Browser rejected a server message')
      if (notice.type === 'session') {
        this.token = notice.token
        if (this.socket.readyState === WebSocket.OPEN) this.send({ type: 'session-ack' })
      }
      else if (notice.type !== 'pulse') this.messages.push(notice)
    })
  }
  send(command: Control) { this.socket.send(JSON.stringify(command)) }
  data(id: string, ...bytes: number[]) { this.socket.send(packet(matchHeader(id), Uint8Array.from(bytes))) }

  async next() {
    const signal = AbortSignal.timeout(4000)
    while (!this.messages.length) await once(this.socket, 'message', { signal })
    return this.messages.shift()!
  }
  async state(phase?: Room['phase']) {
    const event = await this.next()
    assert(!(event instanceof Uint8Array))
    assert.equal(event.type, 'state')
    const { selfId, room } = event
    if (this.id) assert.equal(this.id, selfId)
    this.id = selfId
    assert(this.token)
    if (phase) assert.equal(room.phase, phase)
    return room
  }
  async rejected(command: Control | string | Uint8Array) {
    if (typeof command === 'string' || command instanceof Uint8Array) this.socket.send(command)
    else this.send(command)
    const event = await this.next()
    assert(!(event instanceof Uint8Array))
    assert.equal(event.type, 'error')
    assert(event.message.length)
    return event.code
  }
  async drain() {
    const pong = once(this.socket, 'pong', { signal: AbortSignal.timeout(4000) })
    this.socket.ping()
    await pong
    return this.messages.splice(0)
  }
}

export async function service(t: TestContext, source?: AuthoritySource, attach = attachRooms) {
  const games: {
    match: Match; output: AuthorityOutput; tick: number; disposed: boolean; events: string[]
    inputs: { id: string; payload: Uint8Array; rttMs: number }[]
  }[] = []
  const fixture: AuthorityFactory = (match, output) => {
    const round: typeof games[number] = { match, output, tick: 0, disposed: false, events: [], inputs: [] }
    games.push(round)
    return {
      tickRate: 120,
      tick(n) { round.tick = n },
      input(id, payload, rttMs) { round.inputs.push({ id, payload, rttMs }) },
      disconnect(id) { round.events.push('lost ' + id) },
      reconnect(id) { round.events.push('back ' + id) },
      dispose() { round.disposed = true }
    }
  }
  const server = createServer()
  const rooms = attach(server, catalog, source ?? fixture)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const host = `127.0.0.1:${address.port}`
  const url = `ws://${host}/ws`
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  async function connect(origin?: string, revision = catalog.revision, target = host, marker?: string) {
    const headers = { Host: target, ...(marker && { 'X-GameLobby-Owner': marker }) }
    const socket = new WebSocket(url + '?revision=' + encodeURIComponent(revision), { origin, headers })
    sockets.push(socket)
    const client = new Client(socket)
    await once(socket, 'open')
    return client
  }
  return { connect, server, host, url, games, rooms }
}

export async function state(clients: Client[], phase: Room['phase']) {
  const rooms = await Promise.all(clients.map(c => c.state(phase)))
  for (const room of rooms) assert.deepEqual(room, rooms[0])
  return rooms[0]
}

export async function lobby(t: TestContext, count = 2, source?: AuthoritySource, attach = attachRooms) {
  const serviceInfo = await service(t, source, attach)
  const { connect } = serviceInfo
  const origin = 'http://' + serviceInfo.host
  const leader = await connect(origin)
  leader.send({ type: 'create', gameId: 'example', name: '  Host  ' })
  const clients = [leader]
  const room = await state(clients, 'lobby')
  assert.equal(room.hostId, leader.id)
  assert.equal(room.players[0].name, 'Host')
  assert.equal(room.mapId, 'solo')
  assert.match(room.code, /^[A-Z0-9]{8}$/)
  for (let i = 1; i < count; i++) {
    const guest = await connect(origin)
    guest.send({ type: 'join', name: `Guest ${i}`, code: room.code.toLowerCase() })
    clients.push(guest)
    await state(clients, 'lobby')
  }
  return { ...serviceInfo, leader, clients, code: room.code }
}

export async function launch(clients: Client[]) {
  clients[0].send({ type: 'launch' })
  const room = await state(clients, 'loading')
  assert(room.match)
  assert.equal(room.match.hostId, room.hostId)
  assert.deepEqual(room.match.players, room.players)
  assert.deepEqual(room.ready, [])
  assert.equal(room.result, null)
  return room.match.id
}

export async function play(clients: Client[], id?: string) {
  const matchId = id ?? await launch(clients)
  for (const [i, client] of clients.entries()) {
    client.send({ type: 'ready', matchId })
    const room = await state(clients, 'loading')
    assert.deepEqual(room.ready, clients.slice(0, i + 1).map(c => c.id))
  }
  const room = await state(clients, 'playing')
  assert.equal(room.match?.id, matchId)
  assert(room.startedAt && room.startedAt <= Date.now())
  return matchId
}
