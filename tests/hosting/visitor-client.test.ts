import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { paired } from '../../relay/wire'
import { reconnectWindow, revisionChanged, type Room } from '../../shared/protocol'
import { visitEnvelope, visitFailure, visitPulse, visitWaiting } from '../../shared/visit'
import { connectRoom, connectVisit, type VisitEntry } from '../../web/network'
import { invitation } from '../../web/network/visits'
import { catalog } from '../rooms/support.ts'

const lobby = 'http://127.0.0.1:4200'
const operator = 'http://127.0.0.1:5000'
const target = 'ws://127.0.0.1:4200/visit?revision=' + catalog.revision
const lost = 'The connection to the server was lost.'
const key = 'k'.repeat(43), ticket = 't'.repeat(43), challenge = 'c'.repeat(43)
const access = operator + '/access#' + challenge
const route = { type: 'route', key }
const gated = { ...route, challenge }
const session = { type: 'session', token: 's'.repeat(43) }
const server = {
  id: 'a'.repeat(32), name: 'Server aaaaaa', gameId: 'example', mapId: 'solo', version: '1',
  players: 1, places: 8, space: 63, spectators: 0, accountsOnly: false, password: false
}
const solo = { server, choice: 'play', name: 'Guest' } as const
const protectedEntry = { ...solo, server: { ...server, accountsOnly: true } }
const selfId = randomUUID(), hostId = randomUUID()

function state(watch = false, id = server.id) {
  const room: Room = {
    code: 'ABCDEFGH', phase: 'lobby', hostId, gameId: 'example', mapId: 'solo', autoNext: true,
    queue: [{ id: randomUUID(), gameId: 'example', mapId: 'solo', addedById: hostId, addedBy: 'Host' }],
    players: [hostId, selfId].map(id => ({ id, name: id === hostId ? 'Host' : 'Guest', team: null, settings: { kit: 'plain' } })),
    gameSettings: { minutes: 3 }, mapSettings: { mist: true }, ping: { [selfId]: null, [hostId]: null },
    seats: watch ? [hostId] : [hostId, selfId], spectators: watch ? [selfId] : [], sittingOut: watch ? [selfId] : [],
    readyUp: [], downloads: {},
    publicServer: { id, places: 8, rotating: false, waiting: [], watchOnly: watch ? [selfId] : [] },
    match: null, startedAt: null, ready: [], disconnected: [], scores: {}, teamScores: {}, result: null, note: ''
  }
  return { type: 'state', selfId, room }
}

function setup(t: TestContext) {
  const sockets: Socket[] = []
  class Socket {
    static OPEN = 1
    readyState = 0
    sent: unknown[] = []
    onopen!: () => void
    onclose!: (event: { code: number; reason: string }) => void
    onmessage!: (event: { data: unknown }) => void
    constructor(readonly url: URL) { sockets.push(this) }
    open(expected = target) {
      assert.equal(String(this.url), expected)
      this.readyState = 1
      this.onopen()
    }
    send(text: string) { this.sent.push(JSON.parse(text)) }
    receive(data: unknown) {
      this.onmessage({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) })
    }
    closeCode?: number
    close(code?: number) {
      this.closeCode = code
      this.readyState = 3
    }
    drop(code = 1006) { this.close(); this.onclose({ code, reason: ticket }) }
  }
  const location = { origin: lobby }
  for (const [name, value] of Object.entries({ location, WebSocket: Socket })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, name, saved)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  function advance(ms: number) {
    now += ms
    t.mock.timers.tick(ms)
  }
  async function start(entry: VisitEntry = solo, origin = operator) {
    const log: unknown[] = [], problems: string[] = []
    const index = sockets.length
    const link = connectVisit(origin, catalog, {
      onOpen: () => log.push('open'),
      onAccess: url => log.push(url),
      onEvent: event => log.push(event),
      onVisit: invite => log.push(invite),
      onReconnecting: () => log.push('retry'),
      onClose: reason => problems.push(reason)
    }, entry)
    t.after(link.close)
    await Promise.resolve()
    const socket = sockets[index]
    socket?.open()
    return { link, socket, log, problems }
  }
  return { start, advance, sockets, location }
}

test('solo visits go through the local lobby and open only after the first validated state', async t => {
  const { start } = setup(t)
  const { link, socket, log, problems } = await start(protectedEntry)
  const hello = { type: 'visit', operator, ...protectedEntry }
  assert.deepEqual(socket.sent, [hello])
  link.send({ type: 'rename', name: 'Early' })
  socket.receive(gated)
  socket.receive(visitPulse)
  assert.deepEqual(log, [access])
  socket.receive(session)
  assert.deepEqual(log, [access, undefined])
  link.send({ type: 'launch' })
  const first = state()
  socket.receive(first)
  socket.receive(first)
  assert.deepEqual(log, [access, undefined, first, 'open', first])
  link.send({ type: 'join', name: 'Guest', code: 'ABCDEFGH' })
  const rename = { type: 'rename', name: 'Later' } as const
  link.send(rename)
  link.close()
  assert.deepEqual(socket.sent, [hello, rename, { type: 'leave' }])
  assert.deepEqual(problems, [])
})

for (const password of [false, true]) {
  test('a party ticket is private and used once, with approval before admission (password ' + password + ')', async t => {
    const { start, advance } = setup(t)
    const destination = { ...solo, server: { ...server, password }, choice: 'watch' } as const
    const id = randomUUID(), entry = { invitation: invitation(id, destination, ticket) }
    const { socket, log, problems } = await start(entry)
    assert.deepEqual(entry, { invitation: { id } })
    assert.deepEqual(socket.sent, [{ type: 'visit', operator, ...destination, party: { id, ticket } }])
    const reused = await start(entry)
    assert(!reused.socket && reused.problems.length === 1)
    socket.receive(password ? gated : route)
    socket.receive(visitPulse)
    socket.receive(visitWaiting)
    const approval = password ? [access, undefined] : []
    assert.deepEqual(log, approval)
    for (let i = 0; i < 10; i++) {
      advance(3000)
      socket.receive(visitPulse)
    }
    const room = state(true)
    socket.receive(session)
    socket.receive(room)
    assert.deepEqual(log, [...approval, room, 'open'])
    assert.deepEqual(problems, [])
    assert.equal(socket.sent.length, 1)
  })
}

test('invalid origins, forged invitations, unexpected fields and unsupported choices never open a socket', async t => {
  const { start, sockets, location } = setup(t)
  for (const origin of [lobby, operator + '/', 'http://localhost:5000', 'https://127.0.0.1:5000']) {
    assert.equal((await start(solo, origin)).problems.length, 1)
  }
  for (const entry of [
    { invitation: { id: randomUUID() } }, { ...solo, ticket }, { ...solo, invitation: invitation(randomUUID(), solo, ticket) },
    { ...solo, server: { ...server, url: operator } }, { ...solo, name: ' Guest' },
    { ...solo, choice: 'watch' as const, server: { ...server, gameId: 'other', mapId: 'race' } }
  ]) assert.equal((await start(entry)).problems.length, 1)
  for (const origin of ['http://127.0.0.1', 'http://localhost:4200', 'https://127.0.0.1:4200', 'http://192.168.1.1:4200']) {
    location.origin = origin
    assert.equal((await start()).problems.length, 1)
  }
  assert.equal(sockets.length, 0)
})

test('malformed, crossed and out-of-order replies never reach the app', async t => {
  const { start } = setup(t)
  const group = () => ({ invitation: invitation(randomUUID(), solo, ticket) })
  const cases: [VisitEntry, ...unknown[]][] = [
    [solo, '{'], [solo, ' '.repeat(visitEnvelope) + JSON.stringify(route)], [solo, new ArrayBuffer(8)],
    [solo, visitPulse], [solo, paired], [solo, session], [solo, gated], [protectedEntry, route],
    [protectedEntry, { ...gated, url: lobby }], [protectedEntry, { ...route, challenge: key }],
    [solo, { ...route, key: 'short' }],
    [solo, route, visitWaiting], [solo, route, route], [solo, route, new ArrayBuffer(8)],
    [solo, route, state()], [solo, route, { ...session, key }], [solo, route, { type: 'pulse', key }],
    [solo, route, session, session], [solo, route, session, new ArrayBuffer(8)],
    [group(), route, session], [group(), route, visitWaiting, visitWaiting]
  ]
  for (const [entry, ...frames] of cases) {
    const { socket, problems, log } = await start(entry)
    for (const frame of frames) socket.receive(frame)
    assert.equal(socket.readyState, 3)
    assert.equal(problems.length, 1)
    assert.deepEqual(log, [])
    assert.equal(socket.sent.length, 1)
  }
})

test('a visit checks the public room and role on arrival and on later updates', async t => {
  const { start } = setup(t)
  const privateRoom = state()
  delete privateRoom.room.publicServer
  for (const wrong of [privateRoom, state(false, 'b'.repeat(32)), state(true)]) {
    const { socket, log, problems } = await start()
    socket.receive(route)
    socket.receive(session)
    socket.receive(wrong)
    assert.deepEqual(log, [])
    assert.equal(problems.length, 1)
  }
  const { socket, log, problems } = await start({ ...solo, choice: 'watch' })
  const original = state(true)
  for (const frame of [route, session, original, state()]) socket.receive(frame)
  assert.deepEqual(log, [original, 'open'])
  assert.equal(problems.length, 1)
})

test('a visitor cannot become the host or receive a different public name', async t => {
  const { start } = setup(t)
  const promoted = state(), renamed = state()
  promoted.room.hostId = selfId
  renamed.room.players[1].name = 'Another'
  for (const wrong of [promoted, renamed]) {
    for (const first of [undefined, state()]) {
      const { socket, log, problems } = await start()
      socket.receive(route)
      socket.receive(session)
      if (first) socket.receive(first)
      socket.receive(wrong)
      assert.deepEqual(log, first ? [first, 'open'] : [])
      assert.equal(problems.length, 1)
    }
  }
})

test('only initial admission requires a playing place or an active spectator seat', async t => {
  const { start } = setup(t)
  for (const watch of [false, true]) {
    const entry = watch ? { ...solo, choice: 'watch' as const } : solo
    const sittingOut = state(watch)
    sittingOut.room.seats = [hostId]
    sittingOut.room.spectators = []
    sittingOut.room.sittingOut = [selfId]
    const wrong = await start(entry)
    for (const frame of [route, session, sittingOut]) wrong.socket.receive(frame)
    assert.deepEqual(wrong.log, [])
    assert.equal(wrong.problems.length, 1)

    const first = state(watch)
    const valid = await start(entry)
    for (const frame of [route, session, first, sittingOut]) valid.socket.receive(frame)
    assert.deepEqual(valid.log, [first, 'open', sittingOut])
    assert.deepEqual(valid.problems, [])
  }
})

test('a player can arrive while a match loads and wait for the next round', async t => {
  const { start } = setup(t)
  const { socket, log, problems } = await start()
  const first = state()
  const { room } = first
  room.phase = 'loading'
  room.seats = [hostId]
  room.publicServer!.waiting = [selfId]
  room.match = { id: randomUUID(), hostId, players: [room.players[0]], gameId: 'example', mapId: 'solo',
    gameSettings: room.gameSettings, mapSettings: room.mapSettings }
  for (const frame of [route, session, first]) socket.receive(frame)
  assert.deepEqual(log, [first, 'open'])
  assert.deepEqual(problems, [])
})

test('cancelling a private proposal suppresses its in-flight ticket before the next room update', async t => {
  const { sockets } = setup(t)
  const seen: unknown[] = []
  const home = connectRoom(catalog, {
    onOpen() {}, onEvent() {}, onVisit: invite => seen.push(invite), onClose: assert.fail
  }, lobby + '/ws')
  t.after(home.close)
  await Promise.resolve()
  const socket = sockets[0]
  socket.open(target.replace('/visit', '/ws'))
  const id = randomUUID(), first = state()
  delete first.room.publicServer
  first.room.hostId = selfId
  first.room.proposal = { id, server, answers: {}, expiresAt: Date.now() + 90_000 }
  socket.receive(session)
  socket.receive(first)
  for (const [request, cancel] of [[1, id], [2, randomUUID()]] as const) {
    home.send({ type: 'answer', id, choice: 'play' })
    home.send({ type: 'cancel-proposal', id: cancel })
    socket.receive({ type: 'visit', id, ticket, request })
    assert.deepEqual(seen, cancel === id ? [] : [{ id }])
  }
})

test('cancelling while the first session is in flight ends the visit without a room command', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, link, log, problems } = await start()
  socket.receive(route)
  link.close()
  assert.equal(socket.closeCode, 4002)
  socket.receive(session)
  advance(1000)
  assert.deepEqual(socket.sent, [{ type: 'visit', operator, ...solo }])
  assert.deepEqual(log, [])
  assert.deepEqual(problems, [])
  assert.equal(sockets.length, 1)
})

test('cancellation and rejection remove access without sending a command or retrying', async t => {
  const { start, advance, sockets } = setup(t)
  const reasons = new Set<string>()
  for (const code of [undefined, 1006, 4001, ...Object.values(visitFailure)]) {
    const { socket, link, log, problems } = await start(protectedEntry)
    socket.receive(gated)
    if (code === undefined) link.close()
    else socket.drop(code)
    socket.receive(session)
    assert.deepEqual(log, [access, undefined])
    assert.equal(socket.sent.length, 1)
    if (code === undefined) assert.deepEqual(problems, [])
    else if (code === 1006) assert.deepEqual(problems, [lost])
    else if (code === 4001) assert.deepEqual(problems, [revisionChanged])
    else {
      assert.equal(problems.length, 1)
      assert(!problems[0].includes(ticket))
      if (code === visitFailure.closed) assert.equal(problems[0], 'The visit request was cancelled or expired.')
      reasons.add(problems[0])
    }
  }
  assert.equal(reasons.size, Object.keys(visitFailure).length)
  const count = sockets.length
  advance(1000)
  assert.equal(sockets.length, count)
})

test('pulses prevent idle loss but cannot extend the 95 second admission deadline', async t => {
  const { start, advance } = setup(t)
  const silent = await start()
  silent.socket.receive(route)
  advance(11_000)
  assert.deepEqual(silent.problems, [lost])
  const { socket, log, problems } = await start(protectedEntry)
  socket.receive(gated)
  for (let i = 0; i < 31; i++) {
    advance(3000)
    socket.receive(visitPulse)
  }
  assert.deepEqual(log, [access])
  advance(2000)
  assert.deepEqual(problems, [lost])
  assert.deepEqual(log, [access, undefined])
})

test('a drop before the first state recovers the route, then resumes and rotates the room token', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, link, log, problems } = await start({ invitation: invitation(randomUUID(), solo, ticket) })
  socket.receive(route)
  socket.receive(visitWaiting)
  socket.receive(session)
  socket.drop()
  advance(150)
  const back = sockets[1]
  back.open()
  socket.receive(state())
  const recover = { type: 'recover', key }
  assert.deepEqual(back.sent, [recover])
  back.receive(paired)
  link.send({ type: 'rename', name: 'Early' })
  const rotated = 'r'.repeat(43)
  back.receive({ ...session, token: rotated })
  const first = state()
  first.room.seats = [hostId] // The host changed the seat before our first state arrived.
  first.room.sittingOut = [selfId]
  back.receive(first)
  assert.deepEqual(back.sent, [recover, { type: 'resume', token: session.token }, { type: 'session-ack' }])
  assert.deepEqual(log, ['retry', first, 'open'])
  back.drop()
  advance(150)
  const next = sockets[2]
  next.open()
  next.receive(paired)
  assert.deepEqual(next.sent, [recover, { type: 'resume', token: rotated }])
  advance(reconnectWindow)
  assert.deepEqual(problems, [lost])
})

test('a deliberate visit end never retries or reports a network loss', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, problems, log } = await start()
  const first = state()
  for (const frame of [route, session, first]) socket.receive(frame)
  socket.drop(4002)
  advance(1000)
  assert.deepEqual(problems, ['The visit ended.'])
  assert.deepEqual(log, [first, 'open'])
  assert.equal(sockets.length, 1)
})

test('a host removal notice takes precedence over the following visit close', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, problems, log } = await start()
  const first = state()
  const removed = { type: 'error', code: 'removed', message: 'The host removed you from the room.' }
  for (const frame of [route, session, first, removed]) socket.receive(frame)
  socket.drop(4002)
  advance(1000)
  assert.deepEqual(log, [first, 'open', removed])
  assert.deepEqual(problems, [])
  assert.equal(sockets.length, 1)
})

test('temporary failures after admission share one bounded recovery window', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, problems, log } = await start()
  socket.receive(route)
  socket.receive(session)
  socket.drop(visitFailure.busy)
  let remaining = reconnectWindow
  for (const [delay, code] of [[150, visitFailure.reconnecting], [300, 1013], [600, visitFailure.busy]]) {
    advance(delay)
    remaining -= delay
    const back = sockets.at(-1)!
    back.open()
    assert.deepEqual(back.sent, [{ type: 'recover', key }])
    back.drop(code)
  }
  assert.deepEqual(log, ['retry'])
  assert.deepEqual(problems, [])
  advance(remaining)
  assert.deepEqual(problems, [lost])
  assert.equal(sockets.length, 4)
})

test('a repeated token ends recovery without acknowledging it', async t => {
  const { start, advance, sockets } = setup(t)
  const { socket, problems, log } = await start()
  for (const frame of [route, session]) socket.receive(frame)
  socket.drop()
  advance(150)
  const back = sockets[1]
  back.open()
  back.receive(paired)
  back.receive(session)
  back.receive(state())
  assert.deepEqual(back.sent, [{ type: 'recover', key }, { type: 'resume', token: session.token }])
  assert.deepEqual(log, ['retry'])
  assert.deepEqual(problems, [lost])
})

test('closing a recovering visit releases the seat only after sending resume', async t => {
  const { start, advance, sockets } = setup(t)
  for (const resumed of [false, true]) {
    const { socket, link, problems } = await start()
    for (const frame of [route, session, state()]) socket.receive(frame)
    socket.drop()
    advance(150)
    const back = sockets.at(-1)!
    back.open()
    if (resumed) back.receive(paired)
    link.send({ type: 'launch' })
    link.close()
    assert.equal(back.closeCode, undefined)
    const recover = { type: 'recover', key }
    assert.deepEqual(back.sent, resumed ?
      [recover, { type: 'resume', token: session.token }, { type: 'leave' }] : [recover])
    assert.deepEqual(problems, [])
  }
})

for (const pairedRoute of [false, true]) {
  test('the visit watchdog ' + (pairedRoute ? 'releases an unanswered resume' : 'leaves an unpaired route alone'), async t => {
    const { start, advance, sockets } = setup(t)
    const { socket, problems } = await start()
    for (const frame of [route, session, state()]) socket.receive(frame)
    socket.drop()
    // The first retry ran late, with no online hint and one watchdog tick left.
    advance(reconnectWindow - 1000)
    const back = sockets[1]
    back.open()
    if (pairedRoute) back.receive(paired)
    advance(1000)
    const recover = { type: 'recover', key }
    assert.deepEqual(back.sent, pairedRoute ?
      [recover, { type: 'resume', token: session.token }, { type: 'leave' }] : [recover])
    assert.equal(back.readyState, 3)
    assert.deepEqual(problems, [lost])
  })
}

test('recovery requires exact pairing and stops on terminal closes', async t => {
  const { start, advance, sockets } = setup(t)
  for (const code of [1008, 1009, 1006]) {
    const { socket, problems } = await start()
    for (const frame of [route, session, state()]) socket.receive(frame)
    socket.drop(code)
    if (code === 1006) {
      advance(150)
      const back = sockets.at(-1)!
      back.open()
      back.receive(paired + ' ')
      assert.deepEqual(back.sent, [{ type: 'recover', key }])
    }
    assert.deepEqual(problems, [lost])
  }
})
