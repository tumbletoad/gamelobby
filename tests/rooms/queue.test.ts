import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { advanceDelay, queueLimit, selectionKey, type Control, type Room } from '../../shared/protocol.ts'
import { launch, lobby, play, service, state, type Client } from './support.ts'

const add = (mapId: string, position: 'front' | 'end' = 'end', gameId = 'example') =>
  ({ type: 'queue-add', gameId, mapId, position } as const)
const remove = (id: string) => ({ type: 'queue-remove', id } as const)
const move = (id: string, beforeId: string | null) => ({ type: 'queue-move', id, beforeId } as const)
const auto = (enabled: boolean) => ({ type: 'auto-next', enabled } as const)
const maps = (room: Room) => room.queue.map(item => item.mapId)

async function edit(clients: Client[], command: Control, sender = clients[0], phase: Room['phase'] = 'lobby') {
  sender.send(command)
  return state(clients, phase)
}

test('friends may add either end, remove their own choices and leave the party with a usable queue', async t => {
  const { connect } = await service(t)
  const host = await connect(), guest = await connect()
  const clients = [host, guest]
  const empty = await edit([host], { type: 'create', name: 'First' })
  assert.deepEqual(empty.queue, [])
  assert.equal(empty.autoNext, false)
  await edit(clients, { type: 'join', name: 'Second', code: empty.code }, guest)
  await guest.rejected({ ...add('solo'), mapId: 'absent' })
  await guest.rejected({ ...add('solo'), gameId: 'other' })
  for (const command of [{ ...add('solo'), position: 0 }, { ...remove('x'), id: null }, { type: 'queue-move', id: 'x' },
    { type: 'auto-next', enabled: 1 }]) await guest.rejected(JSON.stringify(command))

  guest.send(add('solo'))
  const first = await state(clients, 'lobby')
  assert.deepEqual(first.seats, [host.id, guest.id])
  const [own] = first.queue
  assert.deepEqual(own, { id: own.id, gameId: 'example', mapId: 'solo', addedById: guest.id, addedBy: 'Second' })
  await edit(clients, { type: 'rename', name: 'Renamed' }, guest)
  const last = await edit(clients, add('duel'))
  assert.deepEqual(last.queue[0], own)
  await guest.rejected(auto(true))
  await guest.rejected({ type: 'launch' })
  await guest.rejected(remove(last.queue[1].id))
  await guest.rejected(move(own.id, null))
  await host.rejected(move(own.id, 'missing'))
  const front = await edit(clients, add('sides', 'front'), guest)
  assert.deepEqual(maps(front), ['sides', 'solo', 'duel'])
  assert.equal(front.mapId, 'sides')
  const reordered = await edit(clients, move(own.id, front.queue[0].id))
  assert.deepEqual(maps(reordered), ['solo', 'sides', 'duel'])
  assert.deepEqual(maps(await edit(clients, move(own.id, null))), ['sides', 'duel', 'solo'])
  assert.deepEqual(maps(await edit(clients, remove(front.queue[0].id), guest)), ['duel', 'solo'])
  await guest.rejected(remove(front.queue[0].id))
  const selected = await edit(clients, { type: 'select', gameId: 'example', mapId: 'coop' })
  assert.deepEqual(maps(selected), ['coop', 'solo'])
  await host.rejected(remove(last.queue[1].id))
  guest.send({ type: 'leave' })
  const after = await host.state('lobby')
  assert.deepEqual(after.queue[1], own)
  await edit([host], remove(own.id))
  const clear = await edit([host], remove(selected.queue[0].id))
  assert.deepEqual(clear.queue, [])
  assert.equal(clear.gameId, undefined)
  assert.deepEqual(clear.seats, [])
  assert.deepEqual(clear.players[0].settings, {})
  await host.rejected({ type: 'launch' })
})

test('mode preferences follow every queued map and only a valid finish advances once', async t => {
  const { clients, games, leader, connect } = await lobby(t)
  const guest = clients[1]
  await edit(clients, add('duel'))
  await edit(clients, add('race', 'end', 'other'), guest)
  const room = await edit(clients, { type: 'mode', modeId: 'pairs' })
  assert.deepEqual(room.queue.map(item => item.modeId), ['pairs', undefined, 'pairs'])
  const first = await launch(clients)
  const loading = await edit(clients, add('coop', 'front'), guest, 'loading')
  assert.deepEqual(maps(loading), ['solo', 'coop', 'duel', 'race'])
  await leader.rejected(remove(room.queue[0].id))
  await leader.rejected(move(room.queue[1].id, room.queue[0].id))
  await edit(clients, remove(loading.queue[1].id), guest, 'loading')
  await play(clients, first)
  const playing = await edit(clients, add('bots', 'front'), guest, 'playing')
  assert.deepEqual(maps(playing), ['solo', 'bots', 'duel', 'race'])
  assert.equal(playing.match?.id, first)
  await leader.rejected(move(room.queue[0].id, null))
  await edit(clients, remove(playing.queue[1].id), guest, 'playing')
  games[0].output.finish({ [leader.id]: 1 }, { sun: 1 }, 'sun')
  const returned = await state(clients, 'lobby')
  assert.deepEqual(maps(returned), ['duel', 'race'])
  assert.equal(returned.result?.match.id, first)
  assert.equal(returned.result?.match.modeId, 'pairs')
  assert.equal(returned.modeId, undefined)
  assert.equal(returned.advanceAt, undefined)
  guest.socket.terminate()
  await leader.state()
  const back = await connect()
  back.send({ type: 'resume', token: guest.token })
  clients[1] = back
  assert.deepEqual(await state(clients, 'lobby'), returned)
  await play(clients)
  games[1].output.finish({})
  const last = await state(clients, 'lobby')
  assert.equal(last.gameId, 'other')
  assert.equal(last.modeId, 'pairs')
  assert.deepEqual(last.players.map(p => p.team), ['clay', 'ice'])
  assert.deepEqual(last.players[0].settings, {})
  assert.deepEqual(last.gameSettings, {})
  assert.deepEqual(last.mapSettings, { laps: 2 })
  await edit(clients, auto(true))
  await play(clients)
  games[2].output.finish({})
  const replay = await state(clients, 'lobby')
  assert.equal(replay.advanceAt, undefined)
  assert.deepEqual(replay.queue, last.queue)
})

test('repeating a choice keeps settings, but an older launch cannot start a replacement item', async t => {
  const { clients, leader, games } = await lobby(t)
  const before = await edit(clients, { type: 'setting', scope: 'map', id: 'mist', value: false })
  const stale = selectionKey(before, { type: 'launch' })
  const repeat = await edit(clients, add('solo', 'front'), clients[1])
  assert.notEqual(repeat.queue[0].id, before.queue[0].id)
  assert.equal(repeat.mapSettings.mist, false)
  await leader.rejected({ type: 'launch', expected: stale })
  await play(clients)
  games[0].output.finish({})
  const next = await state(clients, 'lobby')
  assert.deepEqual(next.queue, before.queue)
  assert.equal(next.mapSettings.mist, false)
})

async function countdown(t: TestContext) {
  const group = await lobby(t)
  const { clients, games } = group
  await edit(clients, add('duel'))
  await edit(clients, auto(true))
  await play(clients)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const now = Date.now()
  games[0].output.finish({})
  const room = await state(clients, 'lobby')
  assert(room.advanceAt && room.advanceAt >= now + advanceDelay)
  assert.equal(room.mapId, 'duel')
  return { ...group, room }
}

test('a countdown pins the next round and starts loading it only after the full delay', async t => {
  const { clients, leader, room } = await countdown(t)
  await leader.rejected(remove(room.queue[0].id))
  const changed = await edit(clients, add('solo', 'front'), clients[1])
  assert.deepEqual(maps(changed), ['duel', 'solo'])
  assert.equal(changed.advanceAt, room.advanceAt)
  t.mock.timers.tick(advanceDelay - 1)
  assert.deepEqual(await leader.drain(), [])
  t.mock.timers.tick(1)
  const loading = await state(clients, 'loading')
  assert.equal(loading.match?.mapId, 'duel')
  assert.equal(loading.advanceAt, undefined)
  assert.equal(loading.result, null)
  assert.deepEqual(loading.ready, [])
})

for (const action of ['disable', 'leave', 'disconnect', 'rules', 'roster', 'launch'] as const) {
  test('the pending start is cancelled on ' + action, async t => {
    const { clients, leader, room } = await countdown(t)
    const guest = clients[1]
    let remaining = clients
    if (action === 'leave') {
      leader.send({ type: 'leave' })
      remaining = [guest]
    } else if (action === 'disconnect') {
      guest.socket.terminate()
      remaining = [leader]
    } else if (action === 'rules') leader.send({ type: 'setting', scope: 'map', id: 'mist', value: false })
    else if (action === 'roster') guest.send({ type: 'seat', seated: false })
    else if (action === 'launch') leader.send({ type: 'launch' })
    else leader.send(auto(false))
    const changed = await state(remaining, action === 'launch' ? 'loading' : 'lobby')
    assert.equal(changed.advanceAt, undefined)
    assert.equal(changed.autoNext, action !== 'disable' && action !== 'leave')
    assert.deepEqual(changed.queue, room.queue)
    if (action === 'leave') assert.equal(changed.hostId, guest.id)
    if (action === 'launch') {
      leader.send({ type: 'return' })
      assert.equal((await state(remaining, 'lobby')).advanceAt, undefined)
    }
    t.mock.timers.tick(advanceDelay + 1)
    assert.deepEqual(await remaining[0].drain(), [])
  })
}

test('loading failure, interruption and bad scores leave the queue untouched, a blocked map waits', async t => {
  const { clients, games, leader } = await lobby(t, 1)
  const room = await edit(clients, add('duel'))
  await edit(clients, auto(true))
  const id = await launch(clients)
  assert.deepEqual((await edit(clients, { type: 'failed', matchId: id })).queue, room.queue)
  await play(clients)
  assert.deepEqual((await edit(clients, { type: 'return' })).queue, room.queue)
  await play(clients)
  games[1].output.finish({ stranger: 1 })
  const bad = await state(clients, 'lobby')
  assert.deepEqual(bad.queue, room.queue)
  assert.equal(bad.advanceAt, undefined)
  await play(clients)
  games[2].output.finish({})
  const blocked = await state(clients, 'lobby')
  assert.equal(blocked.mapId, 'duel')
  assert.equal(blocked.advanceAt, undefined)
  assert.equal(blocked.autoNext, true)
  await leader.rejected({ type: 'launch' })
})

test('a burst of adds stays bounded and does not evict anyone else’s entry', async t => {
  const { clients, leader } = await lobby(t)
  const guest = clients[1]
  for (let i = 0; i < queueLimit - 1; i++) guest.send(add('duel'))
  let room: Room
  do room = await state(clients, 'lobby')
  while (room.queue.length < queueLimit)
  assert.equal(room.queue[0].addedById, leader.id)
  assert.equal(room.queue.length, queueLimit)
  assert.equal(new Set(room.queue.map(item => item.id)).size, queueLimit)
  await guest.rejected(add('solo', 'front'))
  const remaining = await edit(clients, remove(room.queue[2].id), guest)
  assert.deepEqual(remaining.queue, room.queue.filter((_, index) => index !== 2))
})
