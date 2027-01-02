import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchHeader, packet } from '../../shared/protocol.ts'
import { parseCommand } from '../../server/room/commands.ts'
import { lobby, play, state } from './support.ts'

test('a spectator does not take a place, choose another viewer or occupy a team', async t => {
  const { leader, clients, connect, code } = await lobby(t, 2)
  const guest = clients[1]
  leader.send({ type: 'select', gameId: 'example', mapId: 'duel' })
  const chosen = await state(clients, 'lobby')
  const viewer = await connect()
  viewer.send({ type: 'join', name: 'Viewer', code, spectator: true })
  clients.push(viewer)
  const full = await state(clients, 'lobby')
  assert.deepEqual(full.seats, chosen.seats)
  assert.deepEqual(full.spectators, [viewer.id])
  assert.equal(await viewer.rejected({ type: 'seat', seated: true }), 'other')
  assert.equal(await leader.rejected(JSON.stringify({ type: 'spectate', spectating: true, playerId: guest.id })), 'other')
  assert.equal(await guest.rejected({ type: 'spectate', spectating: true, expected: 'previous' }), 'other')
  guest.send({ type: 'ready-up', ready: true })
  assert.deepEqual((await state(clients, 'lobby')).readyUp, [guest.id])
  guest.send({ type: 'spectate', spectating: true, expected: full.queue[0].id })
  const less = await state(clients, 'lobby')
  assert.deepEqual(less.readyUp, [], 'who watches is not ready to play')
  assert.deepEqual(less.seats, [leader.id])
  assert.deepEqual(less.spectators, [viewer.id, guest.id])
  assert.equal(await leader.rejected({ type: 'launch' }), 'other')
  assert.equal(await leader.rejected({ type: 'seat', seated: true, playerId: viewer.id }), 'other')
  viewer.send({ type: 'seat', seated: true })
  assert.deepEqual((await state(clients, 'lobby')).spectators, [guest.id])
  leader.send({ type: 'select', gameId: 'example', mapId: 'sides' })
  const team = await state(clients, 'lobby')
  assert.deepEqual(team.spectators, [guest.id])
  assert.deepEqual(team.seats, [leader.id, viewer.id])
  assert.equal(team.players.find(p => p.id === guest.id)?.team, null)
  leader.send({ type: 'select', gameId: 'other', mapId: 'race' })
  const other = await state(clients, 'lobby')
  assert.deepEqual(other.spectators, [])
  assert.deepEqual(other.seats, team.seats)
  assert.equal(await guest.rejected({ type: 'spectate', spectating: true }), 'other')
  const late = await connect()
  assert.equal(await late.rejected({ type: 'join', code, name: 'Late', spectator: true }), 'other')
  for (const bad of [false, 0, 'true', [], null]) {
    assert.equal(parseCommand(JSON.stringify({ type: 'join', code, name: 'Late', spectator: bad })), null)
  }
  for (const bad of [0, 'true', {}, null]) {
    assert.equal(parseCommand(JSON.stringify({ type: 'spectate', spectating: bad })), null)
    assert.equal(parseCommand(JSON.stringify({ type: 'watching', matchId: 'one', active: bad })), null)
  }
})

for (const reconnect of [false, true]) {
  const condition = reconnect ? 'reconnecting' : 'online'
  test(`a viewer cannot take over a running round when the remaining player is ${condition}`, async t => {
    await checkHandover(await lobby(t, 3), reconnect)
  })
}

async function checkHandover({ leader, clients, connect }: Awaited<ReturnType<typeof lobby>>, reconnect: boolean) {
  const [, viewer, player] = clients
  viewer.send({ type: 'spectate', spectating: true })
  await state(clients, 'lobby')
  leader.send({ type: 'launch' })
  const matchId = (await state(clients, 'loading')).match!.id
  for (const seat of [leader, player]) {
    seat.send({ type: 'ready', matchId })
    await state(clients, 'loading')
  }
  await state(clients, 'playing')
  if (reconnect) {
    player.socket.terminate()
    await state([leader, viewer], 'playing')
  }
  leader.send({ type: 'leave' })
  const remaining = await state(reconnect ? [viewer] : [viewer, player], 'playing')
  assert.equal(remaining.hostId, player.id)
  assert.equal(remaining.match!.hostId, leader.id)
  assert.equal(await viewer.rejected({ type: 'return', roundId: matchId }), 'other')
  const current = reconnect ? await connect() : player
  if (reconnect) {
    current.send({ type: 'resume', token: player.token })
    assert.equal((await state([viewer, current], 'playing')).hostId, current.id)
  }
  current.send({ type: 'return', roundId: matchId })
  await state([viewer, current], 'lobby')
}

test('a round without a spectator view says that it runs, so who wanted to watch waits for its end', async t => {
  const { leader, clients, connect, code } = await lobby(t, 2)
  leader.send({ type: 'select', gameId: 'other', mapId: 'race' })
  await state(clients, 'lobby')
  const late = await connect(), watch = { type: 'join', code, name: 'Late', spectator: true } as const
  assert.equal(await late.rejected(watch), 'other', 'no round to wait for')
  await play(clients)
  assert.equal(await late.rejected(watch), 'in-progress')
})

test('viewers do not gate loading or share a player data path in either direction', async t => {
  const { leader, clients, games, connect, code } = await lobby(t, 2)
  const [, waiting] = clients
  waiting.send({ type: 'seat', seated: false })
  await state(clients, 'lobby')
  leader.send({ type: 'launch' })
  const match = (await state(clients, 'loading')).match!
  const matchId = match.id
  const viewer = await connect()
  viewer.send({ type: 'join', code, name: 'Watcher', spectator: true })
  clients.push(viewer)
  const loading = await state(clients, 'loading')
  assert.deepEqual(loading.match, match)
  assert.deepEqual(loading.spectators, [viewer.id])
  viewer.send({ type: 'progress', matchId, percent: 99 })
  viewer.send({ type: 'ready', matchId })
  viewer.send({ type: 'failed', matchId })
  viewer.send({ type: 'watching', matchId, active: true })
  assert.deepEqual(await viewer.drain(), [])
  assert.equal(await leader.rejected({ type: 'spectate', spectating: true }), 'in-progress')
  leader.send({ type: 'ready', matchId })
  assert.deepEqual((await state(clients, 'loading')).ready, [leader.id])
  await state(clients, 'playing')
  const { output, inputs, events } = games[0]
  assert.equal(output.spectators, false)
  for (const client of [leader, waiting]) client.send({ type: 'watching', active: true, matchId })
  viewer.send({ type: 'watching', active: true, matchId: 'other' })
  for (const client of clients) assert.deepEqual(await client.drain(), [])
  assert.equal(output.spectators, false)
  viewer.send({ type: 'watching', active: true, matchId })
  viewer.data(matchId, 42)
  viewer.send({ type: 'failed', matchId })
  assert.deepEqual(await viewer.drain(), [])
  assert.equal(output.spectators, true)
  assert.deepEqual(inputs, [])
  assert.deepEqual(events, [])
  const bytes = (n: number) => packet(matchHeader(matchId), Uint8Array.of(n))
  output.send(Uint8Array.of(1), viewer.id)
  output.send(Uint8Array.of(2), leader.id)
  output.send(Uint8Array.of(3))
  output.sendSpectators!(Uint8Array.of(4))
  assert.deepEqual(await leader.next(), bytes(2))
  assert.deepEqual(await leader.next(), bytes(3))
  assert.deepEqual(await viewer.next(), bytes(4))
  for (const client of clients) assert.deepEqual(await client.drain(), [])
  waiting.send({ type: 'spectate', spectating: true, expected: matchId })
  assert.deepEqual((await state(clients, 'playing')).spectators, [viewer.id, waiting.id])
  waiting.send({ type: 'watching', matchId, active: true })
  await waiting.drain()
  viewer.send({ type: 'spectate', spectating: false })
  assert.deepEqual((await state(clients, 'playing')).spectators, [waiting.id])
  output.sendSpectators!(Uint8Array.of(5))
  assert.deepEqual(await waiting.next(), bytes(5))
  assert.deepEqual(await viewer.drain(), [])
  waiting.send({ type: 'watching', matchId, active: false })
  await waiting.drain()
  assert.equal(output.spectators, false)
  output.finish({ [leader.id]: 1 }, {}, leader.id)
  const ended = await state(clients, 'lobby')
  assert.deepEqual(ended.spectators, [waiting.id])
  assert.deepEqual(ended.result?.match.players.map(p => p.id), [leader.id])
  assert.equal(await waiting.rejected({ type: 'spectate', spectating: false, expected: matchId }), 'other')
  assert.deepEqual(events, [])
})

test('a late viewer can reconnect, must subscribe again and can be removed without touching the game', async t => {
  const { leader, clients, games, connect, code } = await lobby(t, 1)
  const matchId = await play(clients)
  const { output, events } = games[0]
  const first = await connect()
  first.send({ type: 'join', code, name: 'Late', spectator: true })
  await state([leader, first], 'playing')
  first.send({ type: 'watching', matchId, active: true })
  await first.drain()
  assert.equal(output.spectators, true)
  first.socket.terminate()
  assert.deepEqual((await leader.state('playing')).disconnected, [first.id])
  assert.equal(output.spectators, false)
  const back = await connect()
  back.send({ type: 'resume', token: first.token })
  assert.deepEqual((await state([leader, back], 'playing')).spectators, [first.id])
  assert.equal(output.spectators, false)
  back.send({ type: 'watching', matchId, active: true })
  await back.drain()
  assert.equal(output.spectators, true)
  const replacement = await connect()
  replacement.send({ type: 'resume', token: back.token })
  await state([leader, replacement], 'playing')
  assert.equal(output.spectators, false)
  replacement.send({ type: 'watching', matchId, active: true })
  await replacement.drain()
  assert.equal(output.spectators, true)
  leader.send({ type: 'remove', playerId: first.id })
  assert.deepEqual((await leader.state('playing')).spectators, [])
  assert.equal(output.spectators, false)
  assert.deepEqual(events, [])
  leader.data(matchId, 7)
  await leader.drain()
  assert.equal(games[0].inputs[0].id, leader.id)
})
