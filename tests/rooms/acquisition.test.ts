import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { attachRooms } from '../../server/rooms.ts'
import { loadingIdleMs, loadingLimitMs } from '../../shared/protocol.ts'
import { launch, lobby, play, state } from './support.ts'

// Override the advertised size only. No large files or wall-clock sleeps.
async function downloading(t: TestContext) {
  const { leader, clients, games } = await lobby(t, 2, undefined, (server, catalog, source) => {
    const release = structuredClone(catalog)
    release.games[0].coreBytes = 8 * 1024 ** 3
    return attachRooms(server, release, source)
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const matchId = await launch(clients)
  leader.send({ type: 'ready', matchId })
  await state(clients, 'loading')
  return { leader, clients, guest: clients[1], games, matchId }
}

async function firstPercent(t: TestContext, minutes: number, bytes: (minute: number) => number) {
  const party = await downloading(t)
  const { clients, guest, matchId } = party
  for (let minute = 1; minute <= minutes; minute++) {
    t.mock.timers.tick(60_000 - 1000)
    guest.send({ type: 'progress', matchId, percent: 0, received: bytes(minute) })
    assert.equal((await guest.drain()).length, 0, 'download interrupted at minute ' + minute)
    t.mock.timers.tick(1000)
    if (minute === 1) {
      assert.deepEqual((await state(clients, 'loading')).loading, { [guest.id]: { step: 'download', percent: 0 } })
    } else for (const client of clients) assert.deepEqual(await client.drain(), [])
  }
  return party
}

test('a guest can still download the first percent after ten minutes and start the same match', async t => {
  const { clients, guest, matchId, games } = await firstPercent(t, 12, minute => minute * 128 * 1024)
  assert.equal(games.length, 0)
  guest.send({ type: 'progress', matchId, percent: 100 })
  guest.send({ type: 'ready', matchId })
  await state(clients, 'loading')
  assert.equal((await state(clients, 'playing')).match?.id, matchId)
})

test('steady download milestones do not spend the game startup budget', async t => {
  const { clients, guest, matchId } = await downloading(t)
  for (let percent = 1; percent <= 10; percent++) {
    t.mock.timers.tick(loadingLimitMs / 10 - 1000)
    guest.send({ type: 'progress', matchId, percent, received: Math.ceil(percent * 8 * 1024 ** 3 / 100) })
    assert.deepEqual(await guest.drain(), [])
    t.mock.timers.tick(1000)
    assert.equal((await state(clients, 'loading')).loading?.[guest.id]?.percent, percent)
  }
  guest.send({ type: 'preparing', matchId, percent: 0 })
  assert.deepEqual(await guest.drain(), [])
  t.mock.timers.tick(1000)
  assert.equal((await state(clients, 'loading')).loading?.[guest.id]?.step, 'prepare')
})

test('one player making progress cannot conceal another player who never participates', async t => {
  const { clients, leader } = await lobby(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const matchId = await launch(clients)
  t.mock.timers.tick(loadingIdleMs - 1001)
  leader.send({ type: 'progress', matchId, percent: 10 })
  assert.deepEqual(await leader.drain(), [])
  t.mock.timers.tick(1000)
  await state(clients, 'loading')
  t.mock.timers.tick(1)
  const due = await leader.drain()
  assert.equal(due.length, 1, 'a silent seat must expire after two minutes')
  assert((await clients[1].state('lobby')).note)
})

test('a delayed sample can close the gap, and the host can cancel immediately after two renewals', async t => {
  // The first window closes one KiB short. The next report covers the
  // missing KiB. Only the remainder can count towards the second window.
  const { clients, leader, guest, matchId, games } = await firstPercent(t, 22, minute => (minute * 60 - 1) * 1024)
  leader.send({ type: 'return', roundId: matchId })
  assert.equal((await state(clients, 'lobby')).loading, undefined)
  assert.equal(games.length, 0)
  const retry = await launch(clients)
  guest.send({ type: 'progress', matchId, percent: 99, received: 8 * 1024 ** 3 })
  guest.send({ type: 'progress', matchId: retry, percent: 0, received: 1 })
  assert.deepEqual(await guest.drain(), [])
  t.mock.timers.tick(1000)
  assert.equal((await state(clients, 'loading')).loading?.[guest.id]?.percent, 0)
  await play(clients, retry)
  t.mock.timers.tick(loadingLimitMs)
  for (const client of clients) assert.deepEqual(await client.drain(), [])
})

for (const burst of [0, 4 * 1024 ** 2]) {
  test(`one byte per minute expires even after an initial burst of ${burst} bytes`, async t => {
    const minutes = burst ? 20 : 10
    const { guest, matchId, clients, games } = await firstPercent(t, minutes, minute => burst + minute)
    t.mock.timers.tick(59_000)
    guest.send({ type: 'progress', matchId, percent: 0, received: burst + minutes + 1 })
    assert.deepEqual(await guest.drain(), [])
    t.mock.timers.tick(loadingIdleMs - 60_001)
    for (const client of clients) assert.deepEqual(await client.drain(), [])
    t.mock.timers.tick(1)
    assert((await state(clients, 'lobby')).note)
    assert.equal(games.length, 0)
  })
}

test('verification can straddle a short window, then preparation has its own fixed deadline', async t => {
  const { clients, guest, matchId, games } = await firstPercent(t, 10, minute => (minute * 60 - 1) * 1024)
  t.mock.timers.tick(loadingIdleMs - 1001)
  guest.send({ type: 'progress', matchId, percent: 100 })
  assert.deepEqual(await guest.drain(), [])
  t.mock.timers.tick(1000)
  assert.equal((await state(clients, 'loading')).loading?.[guest.id]?.percent, 100)
  for (let percent = 1; percent <= 9; percent++) {
    t.mock.timers.tick(59_000)
    guest.send({ type: 'preparing', matchId, percent })
    assert.deepEqual(await guest.drain(), [])
    t.mock.timers.tick(1000)
    assert.equal((await state(clients, 'loading')).loading?.[guest.id]?.percent, percent)
  }
  t.mock.timers.tick(59_000)
  assert((await state(clients, 'lobby')).note)
  assert.equal(games.length, 0)
})

test('only safe positive byte counts on incomplete downloads are valid', async t => {
  const { guest, matchId } = await downloading(t)
  const report = { type: 'progress', matchId, percent: 0 }
  for (const received of [0, -1, 0.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    await guest.rejected(JSON.stringify({ ...report, received }))
  }
  await guest.rejected(JSON.stringify({ ...report, received: 1, percent: 100 }))
  await guest.rejected(JSON.stringify({ ...report, received: 1, type: 'preparing' }))
})

test('duplicates, retries, inflated sizes and legacy fallback do not refresh the idle deadline', async t => {
  const { clients, leader } = await lobby(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const guest = clients[1]
  const matchId = await launch(clients)
  leader.send({ type: 'ready', matchId })
  await state(clients, 'loading')
  // The selected core and map advertise 120 + 42 bytes.
  t.mock.timers.tick(60_000)
  guest.send({ type: 'progress', matchId, percent: 97, received: 162 })
  assert.deepEqual(await guest.drain(), [])
  t.mock.timers.tick(1000)
  assert.deepEqual((await state(clients, 'loading')).loading, { [guest.id]: { step: 'download', percent: 97 } })
  t.mock.timers.tick(loadingIdleMs - 2001)
  for (const received of [162, 161, 163, Number.MAX_SAFE_INTEGER, undefined]) {
    guest.send({ type: 'progress', matchId, percent: 98, received })
  }
  assert.deepEqual(await guest.drain(), [])
  t.mock.timers.tick(1000)
  for (const client of clients) assert.deepEqual(await client.drain(), [])
  t.mock.timers.tick(1)
  assert((await state(clients, 'lobby')).note)
})
