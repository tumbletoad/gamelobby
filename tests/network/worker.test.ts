import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import { Host } from '../../server/room/host.ts'
import { PortBudget } from '../../server/room/port.ts'
import { matchHeader, readPacket, snapshotLimit } from '../../shared/protocol.ts'
import { launch, lobby, play, state, type Client } from '../rooms/support.ts'
import { bundleHost } from './bundle.ts'

test('a stopped consumer bounds game traffic independently for each seat, direction and broadcast', () => {
  const players = [{ id: 'one' }, { id: 'two' }]
  const host = new PortBudget(players)
  // Node passes workerData by structured clone. Only the counters are shared.
  const worker = new PortBudget(players, structuredClone(host.pending))
  assert.equal(host.claim('input', 'absent'), false)
  assert.equal(worker.claim('snapshot', 'absent'), false)
  assert.equal(host.claim('input'), false)
  for (let i = 0; i < 64; i++) assert(host.claim('input', 'one'))
  for (let i = 0; i < 8; i++) assert(worker.claim('snapshot', 'one'))
  for (let i = 0; i < 8; i++) assert(worker.claim('snapshot'))
  assert(!host.claim('input', 'one'))
  assert(!worker.claim('snapshot', 'one'))
  assert(!worker.claim('snapshot'))
  assert(host.claim('input', 'two'))
  assert(worker.claim('snapshot', 'two'))
  worker.received('input', 'one')
  host.received('snapshot')
  assert(host.claim('input', 'one'))
  assert(!host.claim('input', 'one'))
  assert(worker.claim('snapshot'))
  assert(!worker.claim('snapshot', 'one'))
  host.received('snapshot', 'one')
  assert(worker.claim('snapshot', 'one'))
  assert(!worker.claim('snapshot', 'one'))
})

test('local registration rejects missing authority files, remote URLs and network shares', () => {
  const games = [{ id: 'one' }, { id: 'two' }]
  const url = new URL('./fixture.mjs', import.meta.url)
  assert.throws(() => new Host(new Map([['one', url]]), games))
  for (const invalid of ['https://example.invalid/game.mjs', 'data:text/plain,abc', 'file://example.invalid/game.mjs']) {
    assert.throws(() => new Host(new URL(invalid), games))
  }
})

test('only the selected local module runs and later changes cannot replace it', async t => {
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const missing = new URL('missing.mjs', authority)
  const registry = new Map([['example', authority], ['other', missing]])
  const { clients, leader } = await lobby(t, 1, registry, attach)
  registry.set('example', missing)
  authority.pathname = missing.pathname
  await readTick(leader, await play(clients))
  leader.send({ type: 'return' })
  await leader.state('lobby')
  leader.send({ type: 'select', gameId: 'other', mapId: 'race' })
  await leader.state('lobby')
  leader.send({ type: 'ready', matchId: await launch(clients) })
  await leader.state('loading')
  assert((await leader.state('lobby')).note.includes('unexpectedly'))
})

async function readTick(client: Client, match: string) {
  client.data(match, 2)
  const frame = await client.next()
  assert(frame instanceof Uint8Array)
  const data = readPacket(matchHeader(match), frame, snapshotLimit)
  assert(data && data.length === 5)
  return new DataView(data.buffer, data.byteOffset, data.length).getUint32(1)
}

test('a live worker releases capacity on both sides of the message port', async t => {
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const { clients, leader } = await lobby(t, 1, authority, attach)
  const match = await play(clients)
  for (let i = 0; i < 40; i++) await readTick(leader, match)
  leader.send({ type: 'return' })
  await leader.state('lobby')
})

test('only local debug mode reports the exception type and reviewed bundle position', async t => {
  const original = process.env.GAMELOBBY_DEBUG
  t.after(() => {
    if (original === undefined) delete process.env.GAMELOBBY_DEBUG
    else process.env.GAMELOBBY_DEBUG = original
  })
  const warn = t.mock.method(console, 'warn', () => {})
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const { clients, leader } = await lobby(t, 1, authority, attach)
  for (const flag of ['0', '1']) {
    process.env.GAMELOBBY_DEBUG = flag
    leader.data(await play(clients), 8)
    const room = await leader.state('lobby')
    assert.equal(room.note, 'The game stopped unexpectedly. The party is still here.')
    assert.equal(room.result, null)
    const log = String(warn.mock.calls.at(-1)?.arguments[0])
    assert.match(log, /simulation step failed/)
    if (flag === '1') assert.match(log, /TypeError in the authority bundle at [1-9]\d*:[1-9]\d*$/)
    else assert.doesNotMatch(log, /TypeError|bundle/)
    assert(!log.includes(leader.id) && !log.includes(leader.token))
    assert.doesNotMatch(log, /private|forged|123:456|file:|\.mjs/i)
  }
})

test('bundled worker keeps ticking while the party owner sends nothing, returns a result and survives a crash', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const { clients, leader } = await lobby(t, 2, authority, attach)
  const guest = clients[1]
  const match = await play(clients)
  const before = await readTick(guest, match)
  await setTimeout(100)
  assert(await readTick(guest, match) > before)
  assert.deepEqual(await leader.drain(), [])
  guest.data(match, 1)
  assert.deepEqual((await state(clients, 'playing')).scores, { [guest.id]: 1 })
  guest.data(match, 1)
  guest.data(match, 1)
  const result = (await state(clients, 'lobby')).result
  assert.equal(result?.winner, guest.id)
  assert.equal(result.scores[guest.id], 3)
  assert.equal(result.stats?.[guest.id]?.jumps, 1)
  for (const action of [3, 4]) {
    const next = await play(clients)
    guest.data(next, action)
    const back = await state(clients, 'lobby')
    assert(back.note && !back.result)
  }
  const recovered = await play(clients)
  await readTick(guest, recovered)
  leader.send({ type: 'return' })
  assert.equal((await state(clients, 'lobby')).result, null)
  assert.equal(warn.mock.calls.length, 2)
  assert.match(String(warn.mock.calls[0].arguments[0]), /processing input/)
  assert.match(String(warn.mock.calls[1].arguments[0]), /worker stopped unexpectedly/)
})

test('a bundled worker declares computer players before the first score', async t => {
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const { clients, leader } = await lobby(t, 1, authority, attach)
  leader.send({ type: 'select', gameId: 'example', mapId: 'bots' })
  await leader.state('lobby')
  const match = await play(clients)
  leader.data(match, 5)
  const live = await leader.state('playing')
  assert.deepEqual(live.computerPlayers, [{ id: 'bot-1', name: 'Iris', team: 'sea' }])
  assert.deepEqual(live.scores, { 'bot-1': 2 })
  assert.deepEqual(live.ready, [leader.id])
  leader.data(match, 6)
  const returned = await leader.state('lobby')
  assert.deepEqual(returned.result?.computerPlayers, live.computerPlayers)
  assert.equal(returned.result?.stats?.['bot-1'].jumps, 1)
  assert.equal(returned.result?.winner, 'sea')
  assert.equal(returned.computerPlayers, undefined)
})

test('a stalled worker returns the party and frees the host for another game', async t => {
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const warn = t.mock.method(console, 'warn', () => {})
  const { clients, leader } = await lobby(t, 1, authority, attach)
  const match = await play(clients)
  leader.data(match, 7)
  const response = await leader.next()
  assert(response instanceof Uint8Array)
  assert.deepEqual(readPacket(matchHeader(match), response, snapshotLimit), Uint8Array.of(7))
  const future = performance.now() + 9000
  const time = t.mock.method(performance, 'now', () => future)
  const room = await leader.state('lobby')
  time.mock.restore()
  assert.equal(room.result, null)
  assert.match(room.note, /stopped unexpectedly/)
  const diagnostic = String(warn.mock.calls[0].arguments[0])
  assert.match(diagnostic, /last reported tick \d+ .*did not respond/)
  assert.match(diagnostic, /Silence \d+ ms.*step gap \d+ ms.*host check gap \d+ ms/)
  assert(!room.note.includes('tick'))
  // This also has to work on hosts with a single worker slot.
  await setTimeout(750)
  await readTick(leader, await play(clients))
})
