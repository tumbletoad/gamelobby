import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { Host } from '../../server/room/host.ts'
import { Party, type Member } from '../../server/room/party.ts'
import type { ReportToHost } from '../../server/room/simulation.ts'
import { advanceDelay, partyLimit, rotationPlaces, selectionKey } from '../../shared/protocol.ts'
import { readNotice } from '../../web/network/validate.ts'
import { fitsParty } from '../../web/servers.ts'
import { catalog, play, state, type Client } from './support.ts'
import type { Visit } from '../../server/room/public.ts'
import { dedicated } from './visitors.ts'

const id = () => randomBytes(16).toString('hex')
const duel = { type: 'queue-add', gameId: 'example', mapId: 'duel', position: 'end' } as const
function operator() {
  const bans: string[] = [], departures: string[] = []
  let ends = 0
  return {
    ban: (player: string) => !!bans.push(player), departed: (player: string) => { departures.push(player) },
    ended: () => { ends++ }, bans, departures, get ends() { return ends }
  }
}

async function setup(t: TestContext, two = false) {
  const info = await dedicated(t)
  const { owner, offer } = info
  if (two) {
    owner.send(duel)
    await owner.state('lobby')
  }
  const ops = operator()
  const listing = id()
  const server = offer()!.open(listing, ops)!
  const open = await owner.state('lobby')
  assert.deepEqual(open.publicServer, { id: listing, places: two ? 2 : 8, waiting: [], watchOnly: [], rotating: false })
  assert(open.autoNext)
  return { ...info, server, ops, open }
}

async function begin(clients: Client[], seats = clients) {
  clients[0].send({ type: 'launch' })
  const room = await state(clients, 'loading')
  for (const c of seats) {
    c.send({ type: 'ready', matchId: room.match!.id })
    await state(clients, 'loading')
  }
  return state(clients, 'playing')
}

test('a public offer needs the original desktop owner and rechecks privacy at activation', async t => {
  const { rooms, offer, code, owner, connect, key } = await dedicated(t)
  const saved = offer()!
  assert(!rooms.publicOffer(code, owner.id, 'x'.repeat(43)))
  assert(!rooms.publicOffer(code, 'another', key))
  assert(!saved.open('bad', operator()))
  const privateShare = rooms.publish(code, owner.id, key, () => {})!
  assert(privateShare)
  assert(!offer())
  assert(!saved.open(id(), operator()))
  privateShare.close()
  const friend = await connect()
  friend.send({ type: 'join', name: 'Friend', code })
  await state([owner, friend], 'lobby')
  assert(!saved.current())
  assert(!saved.open(id(), operator()))
  friend.send(duel)
  const { queue } = await state([owner, friend], 'lobby')
  friend.send({ type: 'leave' })
  await owner.state()
  assert(!offer(), 'queue still contains a private credit')
  owner.send({ type: 'queue-remove', id: queue[1].id })
  await owner.state()
  const first = offer()!
  assert(first.open(id(), operator()))
  await owner.state()
  assert(!first.open(id(), operator()))
  assert(!rooms.publish(code, owner.id, key, () => {}))
  const guest = await connect()
  for (const extra of [{}, { spectator: true }] as const) {
    assert.equal(await guest.rejected({ type: 'join', name: 'Guest', code, ...extra }), 'room-not-found')
  }
})

test('opening a server replaces earlier private queue credits with the public name', async t => {
  const { owner, offer, pipe } = await dedicated(t)
  owner.send(duel)
  await owner.state('lobby')
  const pending = offer()!
  owner.send({ type: 'rename', name: 'Public' })
  await owner.state('lobby')
  const server = pending.open(id(), operator())!
  await owner.state('lobby')
  const friend = await pipe('Friend')
  assert(server.admit([friend.arrival]))
  const room = await state([owner, friend.client], 'lobby')
  assert.deepEqual(room.queue.map(item => item.addedBy), ['Public', 'Public'])
  assert(!JSON.stringify(room).includes('Owner'))
})

test('a visit approved only to watch cannot take an open place, even after reconnecting', async t => {
  const { server, pipe, owner } = await setup(t)
  const viewer = await pipe('Observer')
  const [visit] = server.admit([{ ...viewer.arrival, spectator: true }])!
  const clients = [owner, viewer.client]
  const room = await state(clients, 'lobby')
  assert(room.seats.length < room.publicServer!.places)
  assert.deepEqual(room.publicServer!.watchOnly, [viewer.client.id])
  await viewer.client.rejected({ type: 'seat', seated: true })
  viewer.client.send({ type: 'spectate', spectating: false })
  assert.deepEqual((await state(clients, 'lobby')).spectators, [])
  await owner.rejected({ type: 'seat', seated: true, playerId: viewer.client.id })
  viewer.client.socket.terminate()
  await owner.state('lobby')
  const back = await pipe('Again')
  assert(visit.resume(back.arrival.socket))
  back.client.send({ type: 'resume', token: viewer.client.token })
  const resumed = await state([owner, back.client], 'lobby')
  assert.deepEqual(resumed.publicServer!.watchOnly, [viewer.client.id])
  await back.client.rejected({ type: 'seat', seated: true })
  assert.equal(server.current()!.players, 1)
  visit.leave()
  assert.deepEqual((await owner.state('lobby')).publicServer!.watchOnly, [])
})

test('a refused block leaves the visitor in the room and keeps their place', async t => {
  const { server, pipe, owner, ops } = await setup(t)
  const a = await pipe('Friend')
  assert(server.admit([a.arrival]))
  const clients = [owner, a.client]
  await state(clients, 'lobby')
  ops.ban = () => false
  await owner.rejected({ type: 'remove', playerId: a.client.id })
  assert.deepEqual(ops.departures, [])
  assert.equal(server.current()!.players, 2)
  assert.deepEqual((await begin(clients)).seats, [owner.id, a.client.id])
})

test('the smallest map limits all-or-nothing groups, the frozen rotation and observer roles', async t => {
  const { server, pipe, owner, open } = await setup(t, true)
  const a = await pipe('Friend'), b = await pipe('Viewer')
  assert.equal(server.current()!.places, 2)
  assert(!server.admit([a.arrival, b.arrival]))
  assert(!server.admit([a.arrival, { ...b.arrival, name: ' ', spectator: true }]))
  assert(!server.admit([a.arrival, { ...a.arrival, spectator: true }]))
  assert(!server.admit([]))
  assert.deepEqual(await owner.drain(), [])
  assert.equal(a.client.token, '')
  const people = [owner, a.client, b.client]
  const visits = server.admit([a.arrival, { ...b.arrival, spectator: true }])!
  const full = await state(people, 'lobby')
  assert.deepEqual(full.seats, [owner.id, a.client.id])
  assert.deepEqual(full.spectators, [b.client.id])
  assert.deepEqual(visits.map(v => v.id), [a.client.id, b.client.id])
  assert.equal(server.current()!.spectators, 1)
  assert.equal(server.current()!.players, 2)
  assert(!server.admit([{ ...b.arrival, spectator: true }]))
  for (const client of people) {
    await client.rejected({ type: 'rename', name: 'Another name' })
    await client.rejected(duel)
    await client.rejected({ type: 'auto-next', enabled: false })
    await client.rejected({ type: 'queue-remove', id: open.queue[1].id })
    await client.rejected({ type: 'mode', modeId: 'pairs' })
    await client.rejected({ type: 'select', gameId: 'example', mapId: 'coop' })
  }
  await b.client.rejected({ type: 'seat', seated: true })
  for (const bad of [{ id: 'foreign' }, { rotating: true }, { rotating: 0 }, { places: 8 }, { waiting: [a.client.id] }, { waiting: [b.client.id] },
    { waiting: [owner.id] }, { aliases: ['secret'] }, { watchOnly: [owner.id] }, { watchOnly: [a.client.id] },
    { watchOnly: [b.client.id, b.client.id] }, { watchOnly: undefined }, { watchOnly: ['foreign'] }]) {
    const room = { ...full, publicServer: { ...full.publicServer, ...bad } }
    assert(!readNotice(catalog, JSON.stringify({ type: 'state', selfId: owner.id, room })))
  }
})

test('a guest refuses a server on which somebody has two roles or none', async t => {
  const { server, pipe, owner } = await setup(t)
  const a = await pipe('Viewer'), b = await pipe('Player')
  const clients = [owner, a.client, b.client]
  assert(server.admit([{ ...a.arrival, spectator: true }]))
  await state(clients.slice(0, 2), 'lobby')
  await begin(clients.slice(0, 2), [owner])
  assert(server.admit([b.arrival]))
  const room = await state(clients, 'playing'), out = [a.client.id]
  assert.deepEqual([room.seats, room.publicServer!.waiting, room.sittingOut], [[owner.id], [b.client.id], out])
  const reads = (patch: object, server: object = {}) =>
    !!readNotice(catalog, JSON.stringify({ type: 'state', selfId: owner.id, room: { ...room, ...patch, publicServer: { ...room.publicServer, ...server } } }))
  assert(reads({ spectators: [] }), 'somebody who came to watch can stop')
  assert.deepEqual({
    waitsAndSitsOut: reads({ sittingOut: [...out, b.client.id] }),
    watchesOnlyAndWaits: reads({ spectators: [], sittingOut: [] }),
    watchesOnlyWithAPlace: reads({ spectators: [], sittingOut: [] }, { waiting: [a.client.id, b.client.id] }),
    noRole: reads({}, { waiting: [] })
  }, { waitsAndSitsOut: false, watchesOnlyAndWaits: false, watchesOnlyWithAPlace: false, noRole: false })
})

test('three visitors join together during play, enter the next match and cannot end it', async t => {
  const { owner, pipe, server, games, open } = await setup(t)
  const first = await play([owner])
  const group = [await pipe('One'), await pipe('Two'), await pipe('Three')]
  const visitors = group.map(person => person.client)
  const clients = [owner, ...visitors]
  const visits = server.admit(group.map(person => person.arrival))!
  const during = await state(clients, 'playing')
  assert.deepEqual(during.seats, [owner.id])
  assert.deepEqual(during.publicServer!.waiting, visitors.map(person => person.id))
  assert.equal(server.current()!.players, 4)
  assert.equal(during.match!.players.length, 1)
  visitors[0].data(first, 22)
  await visitors[0].drain()
  assert.deepEqual(games[0].inputs, [])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({ [owner.id]: 1 })
  const next = await state(clients, 'lobby')
  assert.deepEqual(next.publicServer!.waiting, [])
  assert.deepEqual(next.seats, clients.map(c => c.id))
  assert.notEqual(next.queue[0].id, open.queue[0].id)
  assert(next.advanceAt)
  await owner.rejected({ type: 'launch', expected: selectionKey(open, { type: 'launch' }) })
  t.mock.timers.tick(advanceDelay)
  const loading = await state(clients, 'loading')
  assert.equal(loading.match?.players.length, 4)
  for (const c of clients) {
    c.send({ type: 'ready', matchId: loading.match!.id })
    await state(clients, 'loading')
  }
  const playing = await state(clients, 'playing')
  assert.notEqual(first, playing.match!.id)
  assert(!JSON.stringify(games[1].match).includes(open.publicServer!.id))
  await visitors[0].rejected({ type: 'return', roundId: playing.match!.id })
  visits[0].leave()
  const left = await state([owner, visitors[1], visitors[2]], 'playing')
  assert.equal(left.seats.length, 3)
  assert.equal(left.match!.players.length, 4)
})

test('a reserved visitor takes a seat after interrupted loading, or opts out to watch', async t => {
  const { owner, server, pipe } = await setup(t)
  owner.send({ type: 'launch' })
  const { match } = await owner.state('loading')
  const a = await pipe('Newcomer'), b = await pipe('Observer')
  assert(server.admit([a.arrival, b.arrival]))
  const clients = [owner, a.client, b.client]
  await state(clients, 'loading')
  b.client.send({ type: 'spectate', spectating: true })
  const watching = await state(clients, 'loading')
  assert.deepEqual(watching.publicServer!.waiting, [a.client.id])
  owner.send({ type: 'failed', matchId: match!.id })
  const again = await state(clients, 'lobby')
  assert.deepEqual(again.seats, [owner.id, a.client.id])
  assert.deepEqual(again.spectators, [b.client.id])
  assert.equal(again.advanceAt, undefined)
})

test('a player who stops watching can reserve a free place before the next round starts', async t => {
  const { owner, server, pipe, games } = await setup(t, true)
  await play([owner])
  const player = await pipe('Friend'), viewer = await pipe('Spectator')
  assert(server.admit([player.arrival, { ...viewer.arrival, spectator: true }]))
  const clients = [owner, player.client, viewer.client]
  await state(clients, 'playing')
  const wait = { type: 'seat', seated: true, wait: true } as const
  player.client.send({ type: 'spectate', spectating: true })
  await state(clients, 'playing')
  assert.equal(server.current()!.players, 1)
  await player.client.rejected(wait)
  for (const client of [player.client, viewer.client]) {
    client.send({ type: 'spectate', spectating: false })
    await state(clients, 'playing')
  }
  await viewer.client.rejected(wait)
  await player.client.rejected({ type: 'seat', seated: true })
  player.client.send(wait)
  const again = await state(clients, 'playing')
  assert.deepEqual(again.seats, [owner.id])
  assert.deepEqual(again.publicServer!.waiting, [player.client.id])
  assert.deepEqual(again.sittingOut, [viewer.client.id])
  assert.equal(server.current()!.players, 2)
  assert(!server.admit([(await pipe('Another friend')).arrival]))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({ [owner.id]: 1 })
  const next = await state(clients, 'lobby')
  assert.deepEqual(next.seats, [owner.id, player.client.id])
  assert.deepEqual(next.publicServer!.waiting, [])
})

test('a full rotation cannot promise a second place to a former observer', async t => {
  const { owner, server, pipe } = await setup(t, true)
  owner.send({ type: 'launch' })
  await owner.state('loading')
  const a = await pipe('Friend'), b = await pipe('Newcomer')
  assert(server.admit([a.arrival]))
  await state([owner, a.client], 'loading')
  for (const spectating of [true, false]) {
    a.client.send({ type: 'spectate', spectating })
    await state([owner, a.client], 'loading')
  }
  assert(server.admit([b.arrival]))
  await state([owner, a.client, b.client], 'loading')
  await a.client.rejected({ type: 'seat', seated: true, wait: true })
  assert.equal(server.current()!.players, 2)
})

test('a departure during loading restarts the public countdown without the departed player', async t => {
  const { owner, server, pipe } = await setup(t)
  const one = await pipe('One')
  const [visit] = server.admit([one.arrival])!
  const clients = [owner, one.client]
  await state(clients, 'lobby')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  owner.send({ type: 'launch' })
  const first = await state(clients, 'loading')
  visit.leave()
  const retry = await owner.state('lobby')
  assert.equal(typeof retry.advanceAt, 'number')
  assert.equal(retry.result, null)
  assert.equal(retry.publicServer?.interrupted, first.match!.id)
  t.mock.timers.tick(advanceDelay)
  const again = await owner.state('loading')
  assert.equal(again.publicServer?.interrupted, undefined)
  assert.notEqual(again.match!.id, first.match!.id)
  owner.send({ type: 'return', roundId: first.match!.id })
  assert.deepEqual(await owner.drain(), [])
  owner.send({ type: 'return', roundId: again.match!.id })
  assert.equal((await owner.state('lobby')).advanceAt, undefined)
})

test('the operator can answer a departure at once, whatever the round was doing', async t => {
  for (const phase of ['loading', 'playing'] as const) for (const answer of ['replace', 'close'] as const) {
    const { owner, pipe, offer } = await dedicated(t, 'duel')
    const one = await pipe('One'), two = await pipe('Two')
    let visits: Visit[] = []
    const server = offer()!.open(id(), { ...operator(), departed(player) {
      if (player !== visits[0].id) return
      if (answer === 'replace') assert(server.admit([two.arrival]))
      else visits[1].leave()
    } })!
    await owner.state('lobby')
    visits = server.admit(answer === 'replace' ? [one.arrival] : [one.arrival, { ...two.arrival, spectator: true }])!
    const clients = answer === 'replace' ? [owner, one.client] : [owner, one.client, two.client]
    await state(clients, 'lobby')
    if (phase === 'playing') await begin(clients, clients.slice(0, 2))
    else {
      owner.send({ type: 'launch' })
      await state(clients, 'loading')
    }
    visits[0].leave()
    // The room without the player comes first, and then what the operator made of it.
    const left = await owner.state('lobby')
    if (answer === 'close') {
      assert.deepEqual(left.seats, [owner.id])
      const room = await owner.state('lobby')
      assert.deepEqual([room.seats, room.players.length], [[owner.id], 1])
      continue
    }
    const room = await state([owner, two.client], 'lobby')
    assert.deepEqual(room.seats, [owner.id, two.client.id])
    assert(room.advanceAt)
  }
})

test('a public duel can recover after a player quits during play and a replacement arrives', async t => {
  const { owner, pipe, offer } = await dedicated(t, 'duel')
  const server = offer()!.open(id(), operator())!
  await owner.state('lobby')
  const one = await pipe('One'), two = await pipe('Two')
  const [visit] = server.admit([one.arrival])!
  const clients = [owner, one.client]
  await state(clients, 'lobby')
  const matchId = await play(clients)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  visit.leave()
  const short = await owner.state('lobby')
  assert.equal(short.advanceAt, undefined)
  assert.equal(short.publicServer?.interrupted, matchId)
  assert(server.admit([two.arrival]))
  const next = [owner, two.client]
  const enough = await state(next, 'lobby')
  assert(enough.advanceAt)
  owner.send({ type: 'return', roundId: matchId })
  const stopped = await state(next, 'lobby')
  assert.equal(stopped.advanceAt, undefined)
  assert.equal(stopped.publicServer?.interrupted, undefined)
  t.mock.timers.tick(advanceDelay)
  assert.deepEqual(await owner.drain(), [])
})

test('a public team that loses its last player during loading gets one replacement', async t => {
  const { owner, pipe, offer } = await dedicated(t, 'sides')
  const server = offer()!.open(id(), operator())!
  await owner.state('lobby')
  const a = await pipe('One'), b = await pipe('Two')
  const [leaving] = server.admit([a.arrival, b.arrival])!
  const clients = [owner, a.client, b.client]
  const before = await state(clients, 'lobby')
  assert.deepEqual(before.players.map(p => p.team), ['sun', 'sea', 'sun'])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  owner.send({ type: 'launch' })
  await state(clients, 'loading')
  leaving.leave()
  const after = await state([owner, b.client], 'lobby')
  assert.deepEqual(after.players.map(p => p.team), ['sun', 'sea'])
  assert.equal(typeof after.advanceAt, 'number')
  t.mock.timers.tick(advanceDelay)
  await state([owner, b.client], 'loading')
})

test('a repeated public map fills a missing team after play without changing the last result', async t => {
  const { owner, pipe, offer, games } = await dedicated(t, 'sides')
  owner.send({ type: 'teams', policy: 'keep' })
  await owner.state('lobby')
  const server = offer()!.open(id(), operator())!
  await owner.state('lobby')
  const a = await pipe('One'), b = await pipe('Two'), c = await pipe('Three')
  const [first, , last] = server.admit([a.arrival, b.arrival, c.arrival])!
  const clients = [owner, a.client, b.client, c.client]
  await state(clients, 'lobby')
  await play(clients)
  // Keep the WebSocket close timers and their cleanup on the same clock.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  first.leave()
  await state([owner, b.client, c.client], 'playing')
  last.leave()
  const remaining = [owner, b.client]
  const during = await state(remaining, 'playing')
  assert.deepEqual(during.players.map(p => p.team), ['sun', 'sun'])
  games[0].output.finish({})
  const after = await state(remaining, 'lobby')
  assert.deepEqual(after.result?.match.players.map(p => p.team), ['sun', 'sea', 'sun', 'sea'])
  assert.deepEqual(after.players.map(p => p.team), ['sun', 'sea'])
  assert.equal(typeof after.advanceAt, 'number')
  t.mock.timers.tick(advanceDelay)
  await state(remaining, 'loading')
})

test('a public spectator stays out of the roster when the rotation changes games', async t => {
  const { owner, pipe, offer, games } = await dedicated(t)
  owner.send({ ...duel, gameId: 'other', mapId: 'race' })
  await owner.state('lobby')
  const server = offer()!.open(id(), operator())!
  await owner.state('lobby')
  const viewer = await pipe('Watcher')
  assert(server.admit([{ ...viewer.arrival, spectator: true }]))
  const clients = [owner, viewer.client]
  await state(clients, 'lobby')
  await begin(clients, [owner])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({})
  const next = await state(clients, 'lobby')
  assert.equal(next.gameId, 'other')
  assert.deepEqual(next.spectators, [])
  assert.deepEqual(next.seats, [owner.id])
  assert.equal(next.players.length, 2)
  await viewer.client.rejected({ type: 'seat', seated: true })
  await viewer.client.rejected({ type: 'spectate', spectating: true })
  t.mock.timers.tick(advanceDelay)
  const loading = await state(clients, 'loading')
  assert.deepEqual(loading.match?.players.map(p => p.id), [owner.id])
})

test('the owner can remove a player during play and close the visit without handing over the server', async t => {
  const { owner, server, ops, pipe, rooms, connect, key, code } = await setup(t)
  const a = await pipe('One'), b = await pipe('Two')
  const visits = server.admit([a.arrival, b.arrival])!
  const clients = [owner, a.client, b.client]
  await state(clients, 'lobby')
  await begin(clients)
  await a.client.rejected({ type: 'remove', playerId: b.client.id })
  owner.send({ type: 'remove', playerId: a.client.id })
  const remaining = await state([owner, b.client], 'playing')
  assert.deepEqual(remaining.seats, [owner.id, b.client.id])
  assert.deepEqual(ops.bans, [a.client.id])
  assert.deepEqual(await a.client.next(), { type: 'error', code: 'removed', message: 'The host blocked you from this server.' })
  assert.deepEqual(ops.departures, ops.bans)
  assert(!visits[0].resume((await pipe('Late')).arrival.socket))
  const closed = once(owner.socket, 'close', { signal: AbortSignal.timeout(3000) })
  owner.send({ type: 'leave' })
  await closed
  assert.deepEqual(await b.client.next(), { type: 'error', code: 'removed', message: 'The host closed this server.' })
  assert.equal(server.current(), undefined)
  assert.deepEqual(ops.departures, [a.client.id, b.client.id])
  assert(!rooms.publicOffer(code, owner.id, key))
  assert(!visits[1].resume((await pipe('Late')).arrival.socket))
  assert.equal(await (await connect()).rejected({ type: 'resume', token: b.client.token }), 'other')
  server.close()
  assert.equal(ops.ends, 1)
})

test('resume requires the same visitor route and the current room token', async t => {
  const { owner, server, pipe, connect, desktop } = await setup(t)
  const a = await pipe('One'), b = await pipe('Two')
  const visits = server.admit([a.arrival, b.arrival])!
  const clients = [owner, a.client, b.client]
  await state(clients, 'lobby')
  const first = a.client.token
  a.client.socket.terminate()
  await state([owner, b.client], 'lobby')
  assert.equal(await (await connect()).rejected({ type: 'resume', token: first }), 'other')
  const wrong = await pipe('Wrong')
  assert(visits[1].resume(wrong.arrival.socket))
  assert.equal(await wrong.client.rejected({ type: 'resume', token: first }), 'other')
  const back = await pipe('Back')
  assert(visits[0].resume(back.arrival.socket))
  back.client.send({ type: 'resume', token: first })
  await state([owner, back.client, b.client], 'lobby')
  assert.equal(back.client.id, a.client.id)
  assert.notEqual(back.client.token, first)
  owner.socket.terminate()
  await state([back.client, b.client], 'lobby')
  const next = await pipe('Next')
  assert(!server.accepts([next.arrival]))
  const host = await desktop()
  host.send({ type: 'resume', token: owner.token })
  await state([host, back.client, b.client], 'lobby')
  assert(server.accepts([next.arrival]))
})

test('a public host can stop automatic play visibly before enough people have joined', async t => {
  const { server, pipe, owner, games } = await setup(t, true)
  const played = await play([owner])
  games[0].output.finish({})
  const waiting = await owner.state('lobby')
  assert.equal(waiting.publicServer?.rotating, true)
  assert.equal(waiting.advanceAt, undefined)
  owner.send({ type: 'return', roundId: played })
  const stopped = await owner.state('lobby')
  assert.equal(stopped.publicServer?.rotating, false)
  const a = await pipe('Friend')
  assert(server.admit([a.arrival]))
  const enough = await state([owner, a.client], 'lobby')
  assert.equal(enough.advanceAt, undefined)
  assert.equal(enough.publicServer?.rotating, false)
})

test('a map rotation waits for quorum, restores per-round settings and honors a host stop', async t => {
  const { server, pipe, owner, games } = await setup(t, true)
  owner.send({ type: 'setting', scope: 'map', id: 'mist', value: false })
  await owner.state('lobby')
  const played = await play([owner])
  const a = await pipe('Friend')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({})
  const waiting = await owner.state('lobby')
  assert.equal(waiting.result!.match.id, played)
  assert.equal(waiting.mapId, 'duel')
  assert.equal(waiting.advanceAt, undefined)
  assert.equal(waiting.mapSettings.mist, true)
  assert(server.admit([a.arrival]))
  const clients = [owner, a.client]
  const starting = await state(clients, 'lobby')
  assert(starting.advanceAt)
  t.mock.timers.tick(advanceDelay)
  const loading = await state(clients, 'loading')
  await play(clients, loading.match!.id)
  games[1].output.finish({})
  const next = await state(clients, 'lobby')
  assert.equal(next.mapId, 'solo')
  assert.equal(next.mapSettings.mist, false)
  assert(next.advanceAt)
  owner.send({ type: 'return', roundId: loading.match!.id })
  assert.equal((await state(clients, 'lobby')).advanceAt, undefined)
  t.mock.timers.tick(advanceDelay * 2)
  a.client.send({ type: 'setting', scope: 'player', id: 'kit', value: 'swift' })
  const stopped = await state(clients, 'lobby')
  assert.equal(stopped.players[1].settings.kit, 'swift')
  assert.equal(stopped.advanceAt, undefined)
  assert.equal(games.length, 2)
})

test('two instances of the same map retain independent game and map rules after a full cycle', async t => {
  const { owner, games, offer } = await dedicated(t)
  owner.send({ ...duel, mapId: 'solo' })
  await owner.state('lobby')
  const server = offer()!.open(id(), operator())!
  const initial = await owner.state('lobby')
  await play([owner])
  games[0].output.finish({})
  await owner.state('lobby')
  owner.send({ type: 'setting', scope: 'game', id: 'minutes', value: 7 })
  await owner.state('lobby')
  owner.send({ type: 'setting', scope: 'map', id: 'mist', value: false })
  await owner.state('lobby')
  await play([owner])
  games[1].output.finish({})
  const back = await owner.state('lobby')
  assert.deepEqual(back.gameSettings, initial.gameSettings)
  assert.deepEqual(back.mapSettings, initial.mapSettings)
  await play([owner])
  games[2].output.finish({})
  const second = await owner.state('lobby')
  assert.equal(second.mapSettings.mist, false)
  assert.equal(second.gameSettings.minutes, 7)
  server.close()
})

test('a rotating server survives a connection loss and respects a full wait after recovery', async t => {
  const { server, owner, games, pipe } = await setup(t)
  const a = await pipe('First'), b = await pipe('Back')
  const [visit] = server.admit([a.arrival])!
  const clients = [owner, a.client]
  await state(clients, 'lobby')
  await play(clients)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({})
  assert((await state(clients, 'lobby')).advanceAt)
  t.mock.timers.tick(advanceDelay - 1)
  a.client.socket.terminate()
  assert.equal((await owner.state('lobby')).advanceAt, undefined)
  assert(visit.resume(b.arrival.socket))
  b.client.send({ type: 'resume', token: a.client.token })
  const resumed = [owner, b.client]
  assert((await state(resumed, 'lobby')).advanceAt)
  t.mock.timers.tick(advanceDelay - 1)
  assert.deepEqual(await owner.drain(), [])
  t.mock.timers.tick(1)
  await state(resumed, 'loading')
})

test('an owner who waits for a place in private has one when the server opens, and the rotation keeps its size', async t => {
  const { owner, connect, code, offer, pipe, games } = await dedicated(t, 'duel')
  owner.send({ ...duel, mapId: 'solo' })
  await owner.state('lobby')
  owner.send({ type: 'seat', seated: false })
  await owner.state('lobby')
  const friends = [await connect(), await connect()]
  for (const [i, friend] of friends.entries()) {
    friend.send({ type: 'join', name: 'Friend', code })
    await state([owner, ...friends.slice(0, i + 1)], 'lobby')
  }
  owner.send({ type: 'seat', seated: true, wait: true })
  const waiting = await state([owner, ...friends], 'lobby')
  assert(!waiting.seats.includes(owner.id) && !waiting.sittingOut.includes(owner.id))
  for (const [i, friend] of friends.entries()) {
    friend.send({ type: 'leave' })
    await state([owner, ...friends.slice(i + 1)], 'lobby')
  }
  const server = offer()!.open(id(), operator())!
  const open = await owner.state('lobby')
  const a = await pipe('One'), b = await pipe('Two')
  const group = server.accepts([a.arrival, b.arrival]) ? [a, b] : [a]
  assert(server.admit(group.map(person => person.arrival)))
  const players = group.map(person => person.client), clients = [owner, ...players]
  const full = await state(clients, 'lobby')
  await begin(clients, clients.filter(client => full.seats.includes(client.id)))
  games[0].output.finish({})
  const larger = await state(clients, 'lobby')
  assert.equal(larger.mapId, 'solo')
  assert.equal(larger.seats.length, larger.publicServer!.places)
  assert.deepEqual(open.seats, [owner.id])
})

test('an owner who sits out runs the rounds without ever being given a place', async t => {
  const { owner, offer, pipe, games } = await dedicated(t, 'duel')
  owner.send({ ...duel, mapId: 'solo' })
  await owner.state('lobby')
  owner.send({ type: 'seat', seated: false })
  await owner.state('lobby')
  const server = offer()!.open(id(), operator())!
  await owner.state('lobby')
  const a = await pipe('One'), b = await pipe('Two')
  assert(server.admit([a.arrival, b.arrival]))
  const clients = [owner, a.client, b.client], players = clients.slice(1)
  await state(clients, 'lobby')
  await begin(clients, players)
  games[0].output.finish({})
  const larger = await state(clients, 'lobby')
  assert.deepEqual([larger.mapId, larger.seats, larger.sittingOut], ['solo', players.map(c => c.id), [owner.id]])
})

test('nobody sits out on a server, and a place only opens when its player watches or leaves', async t => {
  const { server, pipe, owner } = await setup(t, true)
  const a = await pipe('Friend'), late = await pipe('Late')
  assert(server.admit([a.arrival]))
  const clients = [owner, a.client]
  const full = await state(clients, 'lobby')
  await a.client.rejected({ type: 'seat', seated: false })
  await owner.rejected({ type: 'seat', seated: false })
  await owner.rejected({ type: 'seat', seated: false, playerId: a.client.id })
  assert(!server.accepts([late.arrival]))
  a.client.send({ type: 'spectate', spectating: true })
  assert.deepEqual((await state(clients, 'lobby')).seats, [owner.id])
  a.client.send({ type: 'spectate', spectating: false })
  await state(clients, 'lobby')
  await a.client.rejected({ type: 'seat', seated: false })
  a.client.send({ type: 'seat', seated: true })
  assert.deepEqual((await state(clients, 'lobby')).seats, full.seats)
})

test('the listing promises only places that the room can still supply', async t => {
  const { server, pipe, owner, desktop, connect } = await setup(t)
  const fits = (party: number) => fitsParty({ id: id(), name: '', password: false, accountsOnly: false, ...server.current()! }, party)
  const crowd: Awaited<ReturnType<typeof pipe>>[] = []
  while (crowd.length < partyLimit - 1) crowd.push(await pipe('Viewer ' + crowd.length))
  const visits = server.admit(crowd.map(({ arrival }) => ({ ...arrival, spectator: true as const })))!
  const everyone = [owner, ...crowd.map(({ client }) => client)]
  await state(everyone, 'lobby')
  const late = [await pipe('One'), await pipe('Two')].map(({ arrival }) => arrival)
  const check = (room: number) => {
    for (const party of [1, 2]) {
      assert.equal(server.accepts(late.slice(0, party)), party <= room)
      assert.equal(fits(party), party <= room, `${party} with room for ${room}`)
    }
  }
  check(0)
  const [first, second] = crowd
  first.client.send({ type: 'spectate', spectating: false })
  await state(everyone, 'lobby')
  check(0)
  visits[1].leave()
  const rest = everyone.filter(client => client !== second.client)
  await state(rest, 'lobby')
  check(1)
  assert.equal(server.current()!.spectators, partyLimit - 3, 'who stopped watching is not watching')
  for (const visit of visits.slice(3)) visit.leave()
  const few = [owner, first.client, crowd[2].client]
  await Promise.all(few.map(async client => { while ((await client.state('lobby')).players.length > few.length); }))
  check(2)
  // Nobody gets in while the owner is away.
  owner.socket.terminate()
  await state(few.slice(1), 'lobby')
  check(0)
  const back = await desktop()
  back.send({ type: 'resume', token: owner.token })
  await state([back, ...few.slice(1)], 'lobby')
  check(2)
  // The computer of the owner can have other rooms, and it holds 256 people in all.
  for (let sessions = 3; sessions < 256; sessions++) {
    if (sessions === 255) check(1)
    const other = await connect()
    other.send({ type: 'create', name: 'Other' })
    await other.state('lobby')
  }
  check(0)
})

test('every state of a server gives each person one role, whatever they do', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let seed = 7
  const pick = <T>(list: readonly T[]) => list[(seed = seed * 48271 % 2147483647) % list.length]
  const peer = { rtt: null, write() {}, close() {} }, quiet = () => ({ id: randomUUID(), peer, forget() {} }) as Member
  const seen = new Set<string>()
  for (let run = 0; run < 120; run++) {
    const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
    let report!: ReportToHost
    t.mock.method(host, 'open', (_: unknown, notify: ReportToHost) => { report = notify; return () => {} })
    const owner = quiet(), start = pick(['seated', 'out', 'waiting'])
    const game = catalog.games[0], first = game.maps.find(map => map.id === 'duel')!
    const party = new Party('ABCDEFGH', owner.id, catalog, { game, map: first }, host), { room } = party
    party.add(owner, 'Owner')
    for (const map of [pick(game.maps), pick(game.maps)]) party.act(owner.id, { type: 'queue-add', gameId: game.id, mapId: map.id, position: 'end' })
    party.act(owner.id, { type: 'queue-add', gameId: 'other', mapId: 'race', position: 'end' })
    if (start !== 'seated') party.act(owner.id, { type: 'seat', seated: false })
    if (start === 'waiting') {
      const friends = [quiet(), quiet()]
      for (const friend of friends) party.add(friend, 'Friend')
      party.act(owner.id, { type: 'seat', seated: true, wait: true })
      for (const friend of friends) party.remove(friend)
    }
    const places = rotationPlaces(catalog, room.queue), visitors: Member[] = []
    party.startServer(id(), places)
    const steps: Record<string, (member: Member) => unknown> = {
      admit() {
        const spectator = party.canSpectate() && pick([false, false, true])
        if (!spectator && room.seats.length + room.publicServer!.waiting.length >= places) return
        const member = quiet()
        // They also go when they stay away for too long.
        member.forget = () => { visitors.splice(visitors.indexOf(member), 1) }
        visitors.push(member)
        party.admit([{ member, name: 'Visitor', spectator }])
      },
      watch: ({ id }) => party.act(id, { type: 'spectate', spectating: true }),
      stop: ({ id }) => party.act(id, { type: 'spectate', spectating: false }),
      play: ({ id }) => party.act(id, { type: 'seat', seated: true, ...pick([{}, { wait: true as const }]) }),
      rest: ({ id }) => party.act(id, { type: 'seat', seated: false }),
      place: ({ id: playerId }) => party.act(owner.id, { type: 'seat', seated: pick([true, false]), playerId }),
      lost: member => member !== owner && member.peer && party.lost(member),
      back: member => member.peer || party.resume(member, peer),
      leave: member => member !== owner && party.remove(member),
      launch: () => party.act(owner.id, { type: 'launch' }),
      load() {
        for (const id of room.seats.filter(id => !room.disconnected.includes(id))) if (room.match) party.act(id, { type: 'ready', matchId: room.match.id })
        if (room.phase === 'loading' && room.ready.length === room.seats.length && !room.disconnected.some(id => room.seats.includes(id))) report({ type: 'online' })
      },
      finish: () => room.phase === 'playing' && report({ type: 'finish', scores: {}, teamScores: {}, winner: null }),
      end: () => party.act(owner.id, { type: 'return' }),
      wait: () => t.mock.timers.tick(advanceDelay)
    }
    for (let step = 0; step < 60; step++) {
      const name = pick([...Object.keys(steps), 'admit', 'load', 'load', 'finish'])
      steps[name](pick([owner, ...visitors]))
      const { waiting, watchOnly } = room.publicServer!
      for (const player of room.players) {
        const roles = [room.seats, waiting, room.sittingOut].filter(list => list.includes(player.id)).length
        assert.equal(roles, 1, `${roles} roles after ${start}, ${name}`)
      }
      assert(readNotice(catalog, JSON.stringify({ type: 'state', selfId: owner.id, room })), `unreadable after ${start}, ${name}`)
      seen.add(room.phase)
      if (waiting.length) seen.add('waiting')
      if (room.phase === 'lobby' && room.seats.length === places) seen.add('full')
      if (watchOnly.some(id => !room.spectators.includes(id))) seen.add('stopped watching')
      if (room.sittingOut.some(id => !room.spectators.includes(id) && !watchOnly.includes(id))) seen.add('may play')
    }
    party.dispose()
  }
  assert.deepEqual([...seen].sort(), ['full', 'loading', 'lobby', 'may play', 'playing', 'stopped watching', 'waiting'])
})
