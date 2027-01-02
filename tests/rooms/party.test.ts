import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchHeader, packet, partyLimit, selectionKey, type Control } from '../../shared/protocol.ts'
import { lobby, service, state, type Client } from './support.ts'

const choose = (mapId: string) => ({ type: 'select', gameId: 'example', mapId } as const)

async function edit(clients: Client[], command: Control, sender = clients[0]) {
  sender.send(command)
  return state(clients, 'lobby')
}

test('friends can gather, reconnect and hand over before choosing a game', async t => {
  const { connect } = await service(t)
  const host = await connect(), guest = await connect()
  const empty = await edit([host], { type: 'create', name: 'First', settings: { kit: 'swift' } })
  assert.equal(empty.gameId, undefined)
  assert.equal(empty.mapId, undefined)
  assert.deepEqual(empty.seats, [])
  assert.deepEqual(empty.gameSettings, {})
  assert.deepEqual(empty.players[0].settings, {})
  await host.rejected({ type: 'launch' })
  await host.rejected({ type: 'mode', modeId: 'pairs' })
  await host.rejected({ type: 'setting', scope: 'player', id: 'kit', value: 'swift' })
  await host.rejected({ type: 'seat', seated: true })
  await host.rejected({ type: 'team', team: 'sun' })
  const joined = await edit([host, guest], { type: 'join', name: 'Second', code: empty.code }, guest)
  assert.deepEqual(joined.seats, [])
  await guest.rejected(choose('solo'))
  const named = await edit([host, guest], { type: 'rename', name: 'Pilot' }, guest)
  guest.socket.terminate()
  assert.deepEqual((await host.state()).disconnected, [guest.id])
  const back = await connect()
  back.send({ type: 'resume', token: guest.token })
  assert.deepEqual(await state([host, back], 'lobby'), named)
  assert.equal(back.id, guest.id)
  assert.notEqual(back.token, guest.token)
  host.send({ type: 'leave' })
  assert.equal((await back.state()).hostId, back.id)
  const selected = await edit([back], choose('solo'))
  assert.deepEqual(selected.seats, [back.id])
  assert.deepEqual(selected.players[0].settings, { kit: 'plain' })
})

test('the party cap is independent of every map in the catalog', async t => {
  const { connect, code } = await lobby(t, 1)
  for (let i = 1; i < partyLimit; i++) {
    const next = await connect()
    next.send({ type: 'join', name: 'Guest ' + i, code })
    const room = await next.state('lobby')
    assert.equal(room.players.length, i + 1)
    assert.equal(room.seats.length, Math.min(i + 1, 8))
  }
  const last = await connect()
  assert.equal(await last.rejected({ type: 'join', name: 'Extra', code }), 'room-full')
})

test('only the host moves other players and stale seat changes cannot replace the roster', async t => {
  const { clients, leader } = await lobby(t, 3)
  const [, a, b] = clients
  const duel = await edit(clients, choose('duel'))
  assert.deepEqual(duel.seats, [leader.id, a.id])
  await b.rejected({ type: 'seat', seated: true })
  await b.rejected({ type: 'seat', seated: false, playerId: a.id })
  await b.rejected({ type: 'team', team: 'sun' })
  await leader.rejected({ type: 'seat', seated: true, playerId: 'stranger' })
  for (const bad of [{ seated: 1 }, { seated: false, team: 'sun' }, { seated: true, playerId: 7 }]) {
    await leader.rejected(JSON.stringify({ type: 'seat', ...bad }))
  }
  const unseat = { type: 'seat', seated: false, playerId: a.id } as const
  const previous = selectionKey(duel, { type: 'launch' })
  await b.rejected({ type: 'seat', seated: true, expected: 'other/race//default' })
  const filled = await edit(clients, unseat)
  assert.deepEqual(filled.seats, [leader.id, b.id], 'the friend who waits gets the place')
  await leader.rejected({ type: 'launch', expected: previous })
  const sides = await edit(clients, choose('sides'))
  assert.deepEqual(sides.seats, filled.seats)
  assert.equal(sides.players[1].team, null)
  const moved = await edit(clients, { type: 'seat', seated: true, playerId: a.id, team: 'sea' })
  assert.deepEqual(moved.seats, [leader.id, b.id, a.id])
  assert.deepEqual(moved.players.map(p => p.team), ['sun', 'sea', 'sea'])
  const switched = await edit(clients, { type: 'seat', seated: true, playerId: b.id, team: 'sun' })
  assert.equal(switched.players[2].team, 'sun')
  assert.deepEqual(switched.seats, moved.seats)

  // A change of teams never seats anybody, so it is harmless when it arrives after somebody gave up a place.
  const across = await edit(clients, { type: 'team', team: 'sea', playerId: b.id })
  assert.equal(across.players[2].team, 'sea')
  assert.deepEqual(across.seats, moved.seats)
  await a.rejected({ type: 'team', team: 'sun', playerId: b.id })
  await leader.rejected({ type: 'team', team: 'sun', playerId: 'stranger' })
  await leader.rejected(JSON.stringify({ type: 'team', team: 'sun', playerId: 7 }))
  await edit(clients, { type: 'seat', seated: false }, b)
  await b.rejected({ type: 'team', team: 'sun' })
  await leader.rejected({ type: 'team', team: 'sun', playerId: b.id })
  const again = await edit(clients, { type: 'seat', seated: true, team: 'sun' }, b)
  assert.deepEqual(again.seats, [leader.id, a.id, b.id])
  leader.send({ type: 'launch' })
  const round = await state(clients, 'loading')
  assert.deepEqual(round.match?.players.map(p => p.id), again.seats)
  assert.equal(await b.rejected({ type: 'seat', seated: false }), 'in-progress')
})

test('an organizer outside the match cannot load, fail, steer or receive game traffic', async t => {
  const { clients, leader, connect, games } = await lobby(t, 3)
  const [, a, b] = clients
  await edit(clients, { type: 'seat', seated: false })
  leader.send({ type: 'launch' })
  const start = await state(clients, 'loading')
  const matchId = start.match!.id
  assert.equal(start.hostId, leader.id)
  assert.equal(start.match!.hostId, a.id)
  assert.deepEqual(start.match!.players, start.players.slice(1))
  leader.send({ type: 'progress', matchId, percent: 89 })
  leader.send({ type: 'ready', matchId })
  leader.send({ type: 'failed', matchId })
  assert.deepEqual(await leader.drain(), [])
  await a.rejected({ type: 'return' })
  leader.socket.terminate()
  const present = [a, b]
  assert.deepEqual((await state(present, 'loading')).disconnected, [leader.id])
  for (const c of present) {
    c.send({ type: 'ready', matchId })
    const update = await state(present, 'loading')
    assert.equal(update.loading, undefined)
    assert(!update.ready.includes(leader.id))
  }
  await state(present, 'playing')
  const back = await connect()
  back.send({ type: 'resume', token: leader.token })
  const all = [back, ...present]
  const playing = await state(all, 'playing')
  assert.equal(playing.hostId, back.id)
  assert.deepEqual(playing.seats, [a.id, b.id])
  const [game] = games
  assert.deepEqual(game.events, [])
  back.data(matchId, 17)
  await back.drain()
  assert.deepEqual(game.inputs, [])
  game.output.send(Uint8Array.of(1), back.id)
  const snapshot = Uint8Array.of(2)
  game.output.send(snapshot)
  for (const c of present) assert.deepEqual(await c.next(), packet(matchHeader(matchId), snapshot))
  assert.deepEqual(await back.drain(), [])
  game.output.finish({ [a.id]: 5 }, {}, a.id)
  const result = await state(all, 'lobby')
  assert.equal(result.result?.winner, a.id)
  assert.deepEqual(result.seats, [a.id, b.id])
  assert.deepEqual(result.players, start.players)
  assert.equal(result.hostId, back.id)
})

test('a waiting organizer can leave during loading without costing the players their match', async t => {
  const { clients, leader, games } = await lobby(t, 3)
  const [, guest, player] = clients
  await edit(clients, { type: 'seat', seated: false })
  await edit(clients, { type: 'seat', seated: false }, guest)
  await edit(clients, { type: 'seat', seated: true }, guest)
  leader.send({ type: 'launch' })
  const loading = await state(clients, 'loading')
  const matchId = loading.match!.id
  leader.send({ type: 'leave' })
  const present = [guest, player]
  const transfer = await state(present, 'loading')
  assert.equal(transfer.hostId, player.id)
  assert.deepEqual(transfer.match, loading.match)
  for (const c of present) {
    c.send({ type: 'ready', matchId })
    await state(present, 'loading')
  }
  assert.equal((await state(present, 'playing')).match!.id, matchId)
  assert.deepEqual(games[0].events, [])
  player.send({ type: 'return' })
  await state(present, 'lobby')
})

test('overflow and sitting out are different, and keep restores merged teams after a seat change', async t => {
  const { clients } = await lobby(t, 4)
  const four = await edit(clients, choose('four'))
  await edit(clients, { type: 'teams', policy: 'keep' })
  await edit(clients, choose('duel'))
  // The third player chooses to keep waiting even if the next map has space.
  const waiting = await edit(clients, { type: 'seat', seated: false }, clients[2])
  assert.deepEqual([waiting.seats.length, waiting.sittingOut], [2, [clients[2].id]])
  clients[2].send({ type: 'seat', seated: false })
  assert.deepEqual(await clients[2].drain(), [])
  const sides = await edit(clients, choose('sides'))
  assert.deepEqual(sides.seats, [clients[0].id, clients[1].id, clients[3].id])
  await edit(clients, { type: 'seat', seated: true }, clients[2])
  await edit(clients, { type: 'seat', seated: false }, clients[3])
  await edit(clients, { type: 'seat', seated: true }, clients[3])
  const restored = await edit(clients, choose('four'))
  assert.deepEqual(restored.players, four.players)
})

test('a place that opens before the launch goes to the first friend who waits, and not to a newcomer', async t => {
  const { clients, leader, connect, code } = await lobby(t, 4)
  const [, a, b, c] = clients
  await edit(clients, choose('duel'))
  let room = await edit(clients, { type: 'seat', seated: false }, a)
  assert.deepEqual([room.seats, room.sittingOut], [[leader.id, b.id], [a.id]])
  const late = await connect()
  late.send({ type: 'join', name: 'Late', code })
  const everyone = [...clients, late]
  room = await state(everyone, 'lobby')
  assert.deepEqual(room.seats, [leader.id, b.id])
  // Nobody holds a place for a friend who is away. They get one that is left when they return.
  c.socket.terminate()
  const here = [leader, a, b, late]
  await state(here, 'lobby')
  room = await edit(here, { type: 'seat', seated: false }, b)
  assert.deepEqual(room.seats, [leader.id, late.id])
  room = await edit(here, { type: 'seat', seated: false }, late)
  assert.deepEqual(room.seats, [leader.id])
  const back = await connect()
  back.send({ type: 'resume', token: c.token })
  room = await state([leader, a, b, back, late], 'lobby')
  assert.deepEqual([room.seats, room.sittingOut], [[leader.id, c.id], [a.id, b.id, late.id]])
  // Leaving opens a place as well.
  await edit([leader, a, b, back, late], { type: 'seat', seated: true, wait: true }, late)
  back.send({ type: 'leave' })
  room = await state([leader, a, b, late], 'lobby')
  assert.deepEqual(room.seats, [leader.id, late.id])
})

test('whoever waits longest comes first, whenever they joined the party', async t => {
  const { clients, leader } = await lobby(t, 4)
  const [, seated, b, c] = clients, wait = { type: 'seat', seated: true, wait: true } as const
  await edit(clients, choose('duel'))
  await edit(clients, { type: 'seat', seated: false }, b)
  await edit(clients, wait, b)
  const room = await edit(clients, { type: 'seat', seated: false }, seated)
  assert.deepEqual(room.seats, [leader.id, c.id])
  // The same when a larger map gives out the places.
  await edit(clients, { type: 'seat', seated: false }, b)
  await edit(clients, wait, seated)
  await edit(clients, wait, b)
  assert.deepEqual((await edit(clients, choose('solo'))).seats, [leader.id, c.id, seated.id, b.id])
})

test('a smaller map puts whoever lost their place in the line at once', async t => {
  const { clients, leader } = await lobby(t, 4)
  const [, out, b, c] = clients
  await edit(clients, { type: 'seat', seated: false }, out)
  assert.deepEqual((await edit(clients, choose('duel'))).seats, [leader.id, b.id])
  await edit(clients, { type: 'seat', seated: true, wait: true }, out)
  assert.deepEqual((await edit(clients, { type: 'seat', seated: false }, b)).seats, [leader.id, c.id])
})

test('a larger map keeps no place for a waiting friend who is away', async t => {
  const { clients, leader, connect } = await lobby(t, 3)
  const [, b, c] = clients
  await edit(clients, choose('duel'))
  c.socket.terminate()
  await state([leader, b], 'lobby')
  assert.deepEqual((await edit([leader, b], choose('solo'))).seats, [leader.id, b.id])
  const back = await connect()
  back.send({ type: 'resume', token: c.token })
  assert.deepEqual((await state([leader, b, back], 'lobby')).seats, [leader.id, b.id, c.id], 'it is there when they return')
})

test('a friend without a place settles for themselves whether a larger map may seat them', async t => {
  const { clients, connect } = await lobby(t, 3)
  const [owner, , friend] = clients
  await edit(clients, choose('duel'))
  await friend.rejected({ type: 'seat', seated: true })
  await edit(clients, { type: 'seat', seated: false }, friend)
  await edit(clients, { type: 'seat', seated: true, wait: true }, friend)
  await owner.rejected({ type: 'seat', seated: false, playerId: friend.id })
  await edit(clients, { type: 'seat', seated: false }, friend)
  // Somebody else was faster with the last place. That is no wish to wait for another one.
  await friend.rejected({ type: 'seat', seated: true })
  friend.send({ type: 'rename', name: 'Kit' })
  assert.deepEqual((await friend.state('lobby')).sittingOut, [friend.id])
  for (const client of clients.slice(0, 2)) await client.state('lobby')
  // Nobody else decides.
  await owner.rejected({ type: 'seat', seated: true, playerId: friend.id })
  let room = await edit(clients, { type: 'seat', seated: true, wait: true }, friend)
  assert.deepEqual([room.seats.length, room.sittingOut], [2, []], 'waits again')
  room = await edit(clients, choose('solo'))
  assert.deepEqual(room.seats, clients.map(({ id }) => id))

  // The choice survives a lost connection and the next map, and it can change while the others play.
  await edit(clients, choose('duel'))
  await edit(clients, { type: 'seat', seated: false }, friend)
  friend.socket.terminate()
  for (const client of clients.slice(0, 2)) assert.deepEqual((await client.state('lobby')).disconnected, [friend.id])
  const back = await connect()
  back.send({ type: 'resume', token: friend.token })
  clients[2] = back
  for (const client of clients) assert.deepEqual((await client.state('lobby')).sittingOut, [friend.id])
  back.id = friend.id
  room = await edit(clients, choose('solo'))
  assert.deepEqual([room.seats.length, room.sittingOut], [2, [friend.id]])
  await edit(clients, choose('duel'))
  owner.send({ type: 'launch' })
  for (const client of clients) await client.state('loading')
  back.send({ type: 'seat', seated: true, wait: true })
  for (const client of clients) {
    room = await client.state('loading')
    assert.deepEqual([room.seats.length, room.sittingOut], [2, []])
  }
  assert.equal(await back.rejected({ type: 'seat', seated: true, wait: true }), 'in-progress')
  assert.equal(await owner.rejected({ type: 'seat', seated: false }), 'in-progress')
  // The same map has no place after the round either, and a map with two sides gives one on the smallest.
  owner.send({ type: 'return' })
  for (const client of clients) room = await client.state('lobby')
  assert.deepEqual([room.seats.length, room.sittingOut], [2, []])

  await edit(clients, choose('sides'))
  await edit(clients, { type: 'seat', seated: false }, back)
  owner.send({ type: 'launch' })
  for (const client of clients) await client.state('loading')
  back.send({ type: 'seat', seated: true, wait: true })
  for (const client of clients) room = await client.state('loading')
  assert.deepEqual([room.seats.length, room.sittingOut], [2, []])
  owner.send({ type: 'return' })
  for (const client of clients) room = await client.state('lobby')
  assert.deepEqual(room.seats, clients.map(({ id }) => id))
  assert.ok(room.players.every(({ team }) => team))
})
