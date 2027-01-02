import assert from 'node:assert/strict'
import { once } from 'node:events'
import { availableParallelism } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { matchHeader, packet, snapshotLimit } from '../../shared/protocol.ts'
import { launch, lobby, play, state } from './support.ts'

test('only the authority receives inputs, labels come from the socket, and snapshots may be private', async t => {
  const { clients, games, leader } = await lobby(t, 3)
  const [, guest, other] = clients
  const id = await launch(clients)
  guest.data(id, 3)
  assert.deepEqual(await guest.drain(), [])
  await play(clients, id)
  assert.equal(games[0].inputs.length, 0)
  guest.data(id, 1, 2, 255)
  await guest.drain()
  leader.data(id, 254)
  for (const c of clients) assert.deepEqual(await c.drain(), [])
  assert.deepEqual(games[0].inputs.map(i => [i.id, [...i.payload]]), [[guest.id, [1, 2, 255]], [leader.id, [254]]])
  assert(games[0].inputs.every(i => Number.isFinite(i.rttMs) && i.rttMs >= 0))
  const privateData = Uint8Array.of(9, 0, 7)
  const publicData = Uint8Array.of(8, 6, 5)
  games[0].output.send(privateData, guest.id)
  games[0].output.send(Uint8Array.of(4), 'unknown')
  games[0].output.send(new Uint8Array())
  games[0].output.send(new Uint8Array(snapshotLimit + 1))
  games[0].output.send(publicData)
  assert.deepEqual(await guest.next(), packet(matchHeader(id), privateData))
  for (const c of [leader, guest, other]) assert.deepEqual(await c.next(), packet(matchHeader(id), publicData))
})

test('after cancellation, an eight-seat retry starts in reverse ready order with an active owner', async t => {
  const { clients, leader, games } = await lobby(t, 8)
  const first = await launch(clients)
  leader.send({ type: 'preparing', matchId: first, percent: 100 })
  leader.send({ type: 'return' })
  assert.equal((await state(clients, 'lobby')).loading, undefined)
  const matchId = await launch(clients)
  assert.notEqual(matchId, first)
  leader.send({ type: 'preparing', matchId, percent: 0 })
  leader.send({ type: 'progress', matchId, percent: 100 })
  leader.send({ type: 'preparing', matchId: first, percent: 100 })
  leader.send({ type: 'ready', matchId: first })
  assert.deepEqual(await leader.drain(), [])
  const ready: string[] = []
  for (const seat of [...clients].reverse()) {
    assert.equal(games.length, 0)
    seat.send({ type: 'ready', matchId })
    ready.push(seat.id)
    const room = await state(clients, 'loading')
    assert.deepEqual(room.ready, ready)
    const owner = seat === leader ? undefined : { step: 'prepare', percent: 0 }
    assert.deepEqual(room.loading?.[leader.id], owner)
  }
  assert.equal((await state(clients, 'playing')).loading, undefined)
  assert.equal(games.length, 1)
  for (const [i, client] of clients.entries()) client.data(matchId, i)
  for (const client of clients) assert.deepEqual(await client.drain(), [])
  const { inputs, output } = games[0]
  assert.equal(inputs.length, clients.length)
  for (const [i, client] of clients.entries()) {
    const input = inputs.find(entry => entry.id === client.id)
    assert.deepEqual(input && [...input.payload], [i])
    output.send(Uint8Array.of(42, i), client.id)
  }
  for (const [i, client] of clients.entries()) {
    assert.deepEqual(await client.next(), packet(matchHeader(matchId), Uint8Array.of(42, i)))
  }
})

test('a full party can retry a refused start when another round frees its slot', async t => {
  const { connect, clients, games, leader } = await lobby(t, 8)
  const limit = Math.max(1, Math.min(8, availableParallelism() - 1))
  const occupied = []
  for (let i = 0; i < limit; i++) {
    const solo = await connect()
    solo.send({ type: 'create', gameId: 'example', name: 'Solo' })
    await solo.state('lobby')
    await play([solo])
    occupied.push(solo)
  }
  const matchId = await launch(clients)
  leader.send({ type: 'preparing', matchId, percent: 99 })
  assert.deepEqual(await leader.drain(), [])
  for (const seat of clients.slice(1)) {
    seat.send({ type: 'ready', matchId })
    const room = await state(clients, 'loading')
    assert.equal(room.ready.at(-1), seat.id)
  }
  leader.send({ type: 'ready', matchId })
  const back = await state(clients, 'lobby')
  assert.match(back.note, /too many/)
  assert.equal(back.match, null)
  assert.deepEqual(back.ready, [])
  assert.equal(back.loading, undefined)
  assert.equal(games.length, limit)

  occupied[0].send({ type: 'return' })
  await occupied[0].state('lobby')
  const retry = await play(clients)
  assert.notEqual(retry, matchId)
  assert.equal(games.length, limit + 1)
  assert.equal(games[limit].match.id, retry)
})

for (const outcome of ['result', 'load failure'] as const) {
  test(`a late host return preserves the ${outcome} for the whole party`, async t => {
    const { clients, leader, games } = await lobby(t)
    const guest = clients[1]
    const matchId = await launch(clients)
    if (outcome === 'result') {
      await play(clients, matchId)
      games[0].output.finish({ [leader.id]: 2 }, {}, leader.id)
    } else guest.send({ type: 'failed', matchId })
    const back = await state(clients, 'lobby')
    if (outcome === 'result') assert.equal(back.result?.match.id, matchId)
    else assert.equal(back.note, 'Guest 1 could not load the game.')

    await guest.rejected({ type: 'return' })
    leader.send({ type: 'return' })
    // The next update must still carry the outcome, with no reset in between.
    leader.send({ type: 'rename', name: 'Captain' })
    const next = await state(clients, 'lobby')
    assert.equal(next.result?.match.id, back.result?.match.id)
    assert.equal(next.note, back.note)
    assert.equal(next.players[0].name, 'Captain')
    assert.deepEqual(next.result, back.result)
  })
}

test('browsers cannot send state or scores, old packets cannot control a rematch', async t => {
  const { leader, clients, games } = await lobby(t)
  const id = await play(clients)
  for (const c of clients) {
    for (const type of ['update', 'finish', 'state', 'data']) {
      await c.rejected(JSON.stringify({ type, matchId: id, scores: { [c.id]: 999 }, sender: 'server', payload: [1] }))
    }
  }
  games[0].output.update({ [leader.id]: 1 })
  assert.deepEqual((await state(clients, 'playing')).scores, { [leader.id]: 1 })
  games[0].output.finish({ [leader.id]: 2 }, {}, leader.id)
  const back = await state(clients, 'lobby')
  assert(games[0].disposed)
  assert.equal(back.result?.match.id, id)
  assert.equal(back.result?.winner, leader.id)
  assert.deepEqual(back.result?.scores, { [leader.id]: 2 })
  assert.equal(back.match, null)
  assert.equal(back.startedAt, null)
  assert.deepEqual(back.scores, {})
  const next = await launch(clients)
  assert.notEqual(next, id)
  leader.send({ type: 'ready', matchId: id })
  assert.deepEqual(await leader.drain(), [])
  await play(clients, next)
  games[0].output.finish({ [leader.id]: 100 })
  games[0].output.send(Uint8Array.of(1))
  leader.data(id, 11)
  leader.data(next, 12)
  assert.deepEqual(await leader.drain(), [])
  assert.deepEqual(games[1].inputs.map(i => [...i.payload]), [[12]])
})

test('the last result retains its map, roster, separate team scores and stats across changes and joins', async t => {
  const { leader, clients, games, connect, code } = await lobby(t)
  leader.send({ type: 'select', gameId: 'example', mapId: 'sides' })
  const before = await state(clients, 'lobby')
  const id = await play(clients)
  const scores = { [leader.id]: 1, [clients[1].id]: 20 }
  const teamScores = { sun: 7, sea: 2 }
  const stats = { [leader.id]: { jumps: 5 } }
  games[0].output.update(scores, teamScores)
  const playing = await state(clients, 'playing')
  assert.deepEqual(playing.teamScores, teamScores)
  games[0].output.finish(scores, teamScores, 'sun', stats)
  const { result } = await state(clients, 'lobby')
  assert.equal(result?.match.id, id)
  assert.equal(result.match.mapId, 'sides')
  assert.deepEqual(result.match.players, before.players)
  assert.deepEqual(result.stats, stats)
  assert.deepEqual(result.teamScores, teamScores)
  assert.equal(result.winner, 'sun')
  clients[1].send({ type: 'team', team: 'sun' })
  assert.deepEqual((await state(clients, 'lobby')).result, result)
  leader.send({ type: 'select', gameId: 'other', mapId: 'race' })
  assert.deepEqual((await state(clients, 'lobby')).result, result)
  const friend = await connect()
  friend.send({ type: 'join', name: 'Late', code })
  clients.push(friend)
  assert.deepEqual((await state(clients, 'lobby')).result, result)
  leader.send({ type: 'launch' })
  assert.equal((await state(clients, 'loading')).result, null)
})

test('duplicate score samples stay off the wire while team changes and clears are immediate', async t => {
  const { leader, clients, games } = await lobby(t)
  leader.send({ type: 'select', gameId: 'example', mapId: 'sides' })
  await state(clients, 'lobby')
  await play(clients)
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const { output } = games[0]
  const scores = { [leader.id]: 1, [clients[1].id]: 2 }
  output.update(scores, { sun: 1, sea: 2 })
  assert.deepEqual((await state(clients, 'playing')).scores, scores)
  now += 501
  output.update({ [clients[1].id]: 2, [leader.id]: 1 }, { sea: 2, sun: 1 })
  for (const client of clients) assert.deepEqual(await client.drain(), [])
  now += 501
  output.update(scores, { sun: 2, sea: 2 })
  assert.deepEqual((await state(clients, 'playing')).teamScores, { sun: 2, sea: 2 })
  now += 501
  output.update({})
  const cleared = await state(clients, 'playing')
  assert.deepEqual(cleared.scores, {})
  assert.deepEqual(cleared.teamScores, {})
})

test('bad game output cannot publish a false result or break another room', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { connect, clients, games } = await lobby(t)
  const other = await connect()
  other.send({ type: 'create', gameId: 'example', name: 'Second' })
  await other.state()
  for (const invalid of [
    () => games.at(-1)!.output.finish({ unknown: 9 }),
    () => games.at(-1)!.output.finish({ [clients[0].id]: Infinity }),
    () => games.at(-1)!.output.finish({}, { badTeam: 2 }),
    () => games.at(-1)!.output.finish({}, {}, 'unknown'),
    () => games.at(-1)!.output.finish({}, {}, null, { [clients[0].id]: { hidden: 5 } })
  ]) {
    await play(clients)
    invalid()
    const room = await state(clients, 'lobby')
    assert.equal(room.result, null)
    assert(room.note.includes('invalid'))
  }
  await play([other])
  assert.equal(warn.mock.calls.length, 5)
  for (const call of warn.mock.calls) assert.match(String(call.arguments[0]), /Invalid final scores/)
})

test('debug logs distinguish stat errors without echoing unknown keys or values', async t => {
  const original = process.env.GAMELOBBY_DEBUG
  t.after(() => {
    if (original === undefined) delete process.env.GAMELOBBY_DEBUG
    else process.env.GAMELOBBY_DEBUG = original
  })
  process.env.GAMELOBBY_DEBUG = '1'
  const warn = t.mock.method(console, 'warn', () => {})
  const { clients, leader, games } = await lobby(t)
  const invalidStats: Record<string, number>[] = [{ jumps: 1, privateKey: 12345678 }, { jumps: Infinity }]
  for (const stats of invalidStats) {
    await play(clients)
    games.at(-1)!.output.finish({}, {}, null, { [leader.id]: stats })
    const back = await state(clients, 'lobby')
    assert.equal(back.note, 'The game returned an invalid result.')
    assert.equal(back.result, null)
  }
  const [unknown, value] = warn.mock.calls.map(call => String(call.arguments[0]))
  assert.match(unknown, /Undeclared stat at position 2/)
  assert.match(value, /finite value for stat jumps/)
  for (const log of [unknown, value]) {
    assert(!log.includes(leader.id) && !log.includes(leader.token))
    assert.doesNotMatch(log, /privateKey|12345678|Infinity/)
  }
})

test('a guest can finish a round after the host leaves, using the original roster', async t => {
  const { leader, clients, games } = await lobby(t)
  const guest = clients[1]
  const id = await play(clients)
  leader.send({ type: 'leave' })
  const room = await guest.state('playing')
  assert.equal(room.hostId, guest.id)
  assert.equal(room.match?.hostId, leader.id)
  assert.equal(room.match?.id, id)
  assert.equal(room.match?.players.length, 2)
  assert.deepEqual(games[0].events, ['lost ' + leader.id])
  games[0].output.finish({ [leader.id]: 1, [guest.id]: 3 }, {}, guest.id)
  const { result } = await guest.state('lobby')
  assert.equal(result?.match.players.length, 2)
  assert.equal(result?.winner, guest.id)
  await play([guest])
})

test('a socket interruption releases input and a single-use token resumes the same seat and match', async t => {
  const { clients, leader, games, connect } = await lobby(t)
  const guest = clients[1]
  const matchId = await play(clients)
  const token = leader.token
  assert(token !== guest.token)
  leader.socket.terminate()
  const interrupted = await guest.state('playing')
  assert(!JSON.stringify(interrupted).includes(token))
  assert.deepEqual(interrupted.disconnected, [leader.id])
  const resumed = await connect()
  resumed.send({ type: 'resume', token })
  const room = await state([resumed, guest], 'playing')
  assert.equal(resumed.id, leader.id)
  assert.equal(room.match?.id, matchId)
  assert.deepEqual(room.disconnected, [])
  assert.notEqual(resumed.token, token)
  assert.deepEqual(games[0].events, ['lost ' + leader.id, 'back ' + leader.id])
  await (await connect()).rejected({ type: 'resume', token })
  resumed.data(matchId, 42)
  await resumed.drain()
  assert.equal(games[0].inputs.at(-1)?.id, leader.id)
})

test('a late resume on an abandoned connection cannot evict its successful retry before acknowledgement', async t => {
  const { clients: [host, guest], connect, server, games } = await lobby(t)
  const matchId = await play([host, guest])
  const token = guest.token
  guest.socket.terminate()
  await host.state('playing')
  const old = await connect()
  // Hold the newer connection's session reply until the older uplink catches up.
  const upgraded = once(server, 'upgrade')
  const newer = await connect()
  const [, route] = await upgraded
  route.cork()
  try {
    newer.send({ type: 'resume', token })
    assert.deepEqual((await host.state('playing')).disconnected, [])
    await old.rejected({ type: 'resume', token })
  } finally { route.uncork() }
  assert.equal((await newer.state('playing')).match?.id, matchId)
  newer.data(matchId, 17)
  await newer.drain()
  assert.equal(games[0].inputs.at(-1)?.id, guest.id)
  assert.deepEqual(games[0].events, ['lost ' + guest.id, 'back ' + guest.id])
})

test('a browser going away hands over the host immediately, without a ghost seat on reload', async t => {
  const { clients: [host, guest], connect } = await lobby(t)
  host.socket.close(1001)
  const room = await guest.state('lobby')
  assert.equal(room.hostId, guest.id)
  assert.deepEqual(room.players.map(p => p.id), [guest.id])
  assert.deepEqual(room.disconnected, [])
  await (await connect()).rejected({ type: 'resume', token: host.token })
})

test('a new socket may take over a half-open route without the old close removing its seat', async t => {
  const { clients, leader, connect } = await lobby(t)
  const next = await connect()
  const oldClosed = once(leader.socket, 'close')
  next.send({ type: 'resume', token: leader.token })
  assert.equal((await state([next, clients[1]], 'lobby')).hostId, leader.id)
  assert.equal((await oldClosed)[0], 4002)
  await play([next, clients[1]])
})

test('factory, input, and tick failures stop only the affected round', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  let round = 0
  const { clients, leader } = await lobby(t, 1, () => {
    round++
    if (round === 1) throw new Error('test factory')
    return {
      tickRate: 120,
      input() { if (round === 2) throw new Error('test input') },
      tick() { if (round === 3) throw new Error('test tick') }
    }
  })
  const matchId = await launch(clients)
  leader.send({ type: 'ready', matchId })
  await leader.state('loading')
  assert((await leader.state('lobby')).note)
  leader.data(await play(clients), 1)
  assert((await leader.state('lobby')).note)
  await play(clients)
  assert((await leader.state('lobby')).note)
  await play(clients)
  await setImmediate()
  assert.equal(round, 4)
  const logs = warn.mock.calls.map(c => String(c.arguments[0]))
  assert.equal(logs.length, 3)
  assert.match(logs[0], /example\/solo .*create the authority/)
  assert.match(logs[1], /at tick \d+ .*processing input/)
  assert.match(logs[2], /at tick 1 .*step failed/)
  for (const sensitive of [leader.id, leader.token, matchId, 'test factory', 'test input', 'test tick']) {
    assert(!logs.join(' ').includes(sensitive))
  }
})
