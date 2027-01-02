import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test, type TestContext } from 'node:test'
import { matchHeader, packet, reconnectWindow, spectatorLimit, type Room } from '../../shared/protocol.ts'
import { connectRoom } from '../../web/network.ts'
import { catalog } from '../rooms/support.ts'

const token = 'A'.repeat(43)
const selfId = 'c6053aa3-93ea-4163-b727-a68e95b28646'
const room: Room = {
  code: 'ABCDEFGH', phase: 'lobby', seats: [selfId], hostId: selfId, gameId: 'example', mapId: 'solo',
  spectators: [], sittingOut: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: crypto.randomUUID(), gameId: 'example', mapId: 'solo', addedById: selfId, addedBy: 'Guest' }],
  players: [{ id: selfId, name: 'Guest', team: null, settings: { kit: 'plain' } }],
  gameSettings: { minutes: 3 }, mapSettings: { mist: true }, ping: { [selfId]: null },
  match: null, startedAt: null, ready: [], disconnected: [], scores: {}, teamScores: {}, result: null, note: ''
}

// A suspended tab can run a retry much later than planned. Use the actual
// connection and notice reader, moving only the clock and the socket events.
async function connected(t: TestContext) {
  const page = new EventTarget()
  const routes: Route[] = []
  class Route {
    static OPEN = 1
    readyState = 0
    sent: unknown[] = []
    onopen!: () => void
    onclose!: (event: { code: number }) => void
    onmessage!: (event: { data: string | ArrayBufferLike }) => void
    constructor() { routes.push(this) }
    open() { this.readyState = 1; this.onopen() }
    send(text: string) { this.sent.push(JSON.parse(text)) }
    receive(data: object) { this.onmessage({ data: JSON.stringify(data) }) }
    close() { this.readyState = 3 }
    drop() { this.close(); this.onclose({ code: 1006 }) }
  }
  for (const [name, value] of Object.entries({ window: page, WebSocket: Route })) {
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
  const online = () => page.dispatchEvent(new Event('online'))
  const status: string[] = []
  const link = connectRoom(catalog, {
    onOpen() { status.push('open') },
    onEvent(event) { status.push(event.type) },
    onReconnecting() { status.push('retry') },
    onClose() { status.push('closed') }
  }, 'ws://127.0.0.1/ws')
  await Promise.resolve()
  const first = routes[0]
  first.open()
  first.receive({ type: 'session', token })
  first.receive({ type: 'state', selfId, room })
  return { page, link, routes, status, online, advance, first }
}

async function interrupt(t: TestContext, shift = 0) {
  const { page, link, routes, status, online, advance, first } = await connected(t)
  online()
  if (shift) advance(shift)
  first.drop()
  online()
  assert.equal(routes.length, 1)
  advance(reconnectWindow - 200)
  assert.equal(routes.length, 2)
  online()
  assert.equal(routes.length, 2)
  routes[1].drop()
  assert.deepEqual(status, ['open', 'state', 'retry'])
  return { page, link, routes, status, online, advance }
}

test('only the badge for the selected files leaves the device, and a mode change guards readiness', async t => {
  const { link, advance, first } = await connected(t)
  t.after(() => link.close())
  const report = { type: 'download', gameId: 'example', mapId: 'solo' } as const
  for (const status of [{ percent: 5.2 }, { percent: 0, other: 'not public' }]) link.send({ ...report, status })
  const local = { ...report, status: { percent: 6 }, privateFiles: ['not public'] }
  link.send(local)
  const chosen = { ...room, modePreference: 'dash', modeId: 'dash', queue: [{ ...room.queue[0], modeId: 'dash' }] }
  first.receive({ type: 'state', selfId, room: chosen })
  link.send({ type: 'ready-up', ready: true })
  advance(500)
  assert.deepEqual(first.sent, [
    { ...report, status: { percent: 6 } },
    { type: 'ready-up', ready: true, expected: room.queue[0].id + '/dash' }
  ])
})

test('download reports have a trailing value and never cross a map change or reconnect', async t => {
  const { link, advance, first } = await connected(t)
  t.after(() => link.close())
  const report = { type: 'download', gameId: 'example', mapId: 'solo' } as const
  for (let percent = 0; percent <= 100; percent++) link.send({ ...report, status: { percent } })
  link.send({ ...report, status: 'ready' })
  link.send({ type: 'ready-up', ready: true })
  advance(249)
  assert.deepEqual(first.sent, [
    { ...report, status: { percent: 0 } },
    { type: 'ready-up', ready: true, expected: room.queue[0].id }
  ])
  advance(1)
  assert.deepEqual(first.sent.at(-1), { ...report, status: 'ready' })
  link.send({ ...report, status: 'missing' })
  const changed = { ...room, mapId: 'duel', queue: [{ ...room.queue[0], id: crypto.randomUUID(), mapId: 'duel' }] }
  first.receive({ type: 'state', selfId, room: changed })
  link.send({ ...report, status: 'missing' })
  advance(500)
  assert.equal(first.sent.length, 3)
  link.send({ ...report, mapId: 'duel', status: 'missing' })
  link.send({ ...report, mapId: 'duel', status: 'ready' })
  first.drop()
  advance(500)
  assert.deepEqual(first.sent.at(-1), { ...report, mapId: 'duel', status: 'missing' })
})

test('spectator sockets only subscribe after local start and restore that subscription on resume', async t => {
  const { link, advance, routes, status, first } = await connected(t)
  t.after(() => link.close())
  link.send({ type: 'spectate', spectating: true })
  assert.deepEqual(first.sent, [{ type: 'spectate', spectating: true, expected: room.queue[0].id }])
  const hostId = crypto.randomUUID(), matchId = crypto.randomUUID()
  const host = { ...room.players[0], id: hostId, name: 'Host' }
  const match = { id: matchId, hostId, players: [host], gameId: room.gameId, mapId: room.mapId,
    gameSettings: room.gameSettings, mapSettings: room.mapSettings }
  const watching = { ...room, hostId, match, phase: 'loading', players: [host, ...room.players],
    seats: [hostId], spectators: [selfId], sittingOut: [selfId], ping: { [selfId]: null, [hostId]: null } }
  const subscribe = { type: 'watching', matchId, active: true } as const
  first.receive({ type: 'state', selfId, room: watching })
  link.send(subscribe)
  link.send({ type: 'failed', matchId })
  link.send({ type: 'ready', matchId })
  link.send({ type: 'progress', matchId, percent: 99 })
  const playing = { ...watching, phase: 'playing', startedAt: 123, ready: [hostId] }
  first.receive({ type: 'state', selfId, room: playing })
  const data = (size: number) => ({ data: packet(matchHeader(matchId), new Uint8Array(size)).buffer })
  first.onmessage(data(1))
  assert.equal(status.at(-1), 'state')
  link.send({ type: 'data', matchId, payload: Uint8Array.of(42) })
  assert.equal(first.sent.length, 1)
  link.send(subscribe)
  assert.deepEqual(first.sent.at(-1), subscribe)
  first.onmessage(data(spectatorLimit + 1))
  assert.equal(status.at(-1), 'state')
  first.onmessage(data(spectatorLimit))
  assert.equal(status.at(-1), 'data')
  first.drop()
  advance(151)
  const back = routes[1]
  back.open()
  back.receive({ type: 'session', token: 'B'.repeat(43) })
  back.receive({ type: 'state', selfId, room: playing })
  assert.deepEqual(back.sent, [{ type: 'resume', token }, { type: 'session-ack' }, subscribe])
  link.send({ type: 'spectate', spectating: false })
  assert.deepEqual(back.sent.at(-1), { type: 'spectate', spectating: false, expected: matchId })
  back.receive({ type: 'state', selfId, room: { ...playing, spectators: [] } })
  back.onmessage(data(1))
  assert.equal(status.at(-1), 'state')
})

test('online can use the last gap once, without interrupting a resume or joining twice', async t => {
  const { routes, status, online, advance, link } = await interrupt(t, 100)
  online()
  online()
  assert.equal(routes.length, 3)
  const restored = routes[2]
  restored.open()
  assert.deepEqual(restored.sent, [{ type: 'resume', token }])
  routes[1].onclose({ code: 4002 })
  restored.receive({ type: 'session', token: 'B'.repeat(43) })
  advance(100) // Watchdog before the deadline.
  advance(160) // In-flight room arrives 60 ms after the last possible retry.
  restored.receive({ type: 'state', selfId, room })
  advance(900)
  online()
  assert.equal(routes.length, 3)
  assert.deepEqual(status, ['open', 'state', 'retry', 'state', 'open'])
  assert.deepEqual(restored.sent.at(-1), { type: 'session-ack' })
  link.close()
})

test('a second loss restarts backoff and cancels the previous expiry', async t => {
  const { routes, status, online, advance, link } = await interrupt(t, 100)
  online()
  assert.equal(routes.length, 3)
  const restored = routes[2]
  restored.open()
  const rotated = 'B'.repeat(43)
  restored.receive({ type: 'session', token: rotated })
  restored.receive({ type: 'state', selfId, room })
  restored.drop()
  advance(150)
  assert.equal(routes.length, 4)
  routes[3].open()
  assert.deepEqual(routes[3].sent, [{ type: 'resume', token: rotated }])
  routes[3].drop()
  advance(299) // The first outage's timer would have fired 50 ms into this wait.
  assert.equal(routes.length, 4)
  advance(1)
  assert.equal(routes.length, 5)
  assert.equal(status.at(-1), 'retry')
  link.close()
})

test('a false online signal keeps the original deadline', async t => {
  const { routes, status, online, advance, page } = await interrupt(t, 100)
  online()
  assert.equal(routes.length, 3)
  routes[2].drop()
  advance(199)
  online()
  assert.equal(status.at(-1), 'retry')
  advance(1)
  assert.equal(status.at(-1), 'closed')
  assert.equal(routes.length, 3)
  assert.equal(getEventListeners(page, 'online').length, 0)
})

test('without an online signal the last wait still expires', async t => {
  const { routes, status, online, advance } = await interrupt(t, 100)
  advance(200)
  online()
  assert.equal(routes.length, 2)
  assert.equal(status.at(-1), 'closed')
})

test('leaving during the last wait cancels the retry and removes the online listener', async t => {
  const { link, routes, status, page, online, advance } = await interrupt(t)
  link.send({ type: 'leave' })
  online()
  advance(1000)
  assert.equal(getEventListeners(page, 'online').length, 0)
  assert.equal(routes.length, 2)
  assert.equal(status.at(-1), 'retry')
})

test('the watchdog relinquishes a paired final attempt whose room never arrived', async t => {
  const { routes, status, online, advance } = await interrupt(t)
  online()
  assert.equal(routes.length, 3)
  const stalled = routes[2]
  stalled.open()
  advance(200)
  assert.equal(status.at(-1), 'closed')
  assert.deepEqual(stalled.sent, [{ type: 'resume', token }, { type: 'leave' }])
  stalled.receive({ type: 'state', selfId, room })
  assert.equal(status.at(-1), 'closed')
})
