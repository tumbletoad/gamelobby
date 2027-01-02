import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { AuthorityOutput } from '../../sdk/authority.ts'
import { Host } from '../../server/room/host.ts'
import { Party, choice, type Member, type Peer } from '../../server/room/party.ts'
import { catalog } from './support.ts'

test('download percentages share a single slow update and never delay a new choice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
  const messages: string[] = []
  const leader = randomUUID()
  const party = new Party('ABCDEFGH', leader, catalog, choice(catalog, 'example', 'solo')!, host)
  t.after(() => party.dispose())
  const ids = [leader, ...Array.from({ length: 7 }, () => randomUUID())]
  for (const id of ids) party.add({ id, forget() {}, peer: {
    rtt: 1, close() {}, write(message) { if (id === leader) messages.push(JSON.stringify(message)) }
  } }, 'Guest')
  messages.length = 0
  const report = { type: 'download', gameId: 'example', mapId: 'solo' } as const
  for (let percent = 1; percent <= 10; percent++) {
    for (const id of ids) party.act(id, { ...report, status: { percent } })
    t.mock.timers.tick(100)
  }
  assert.equal(messages.length, 1)
  assert.deepEqual(JSON.parse(messages[0]).room.downloads, Object.fromEntries(ids.map(id => [id, { percent: 10 }])))
  party.act(leader, { ...report, status: { percent: 11 } })
  party.act(leader, { type: 'select', gameId: 'example', mapId: 'sides' })
  assert.equal(messages.length, 2)
  assert.deepEqual(JSON.parse(messages[1]).room.downloads, {})
  t.mock.timers.tick(1000)
  assert.equal(messages.length, 2)
})

test('loading reports and readiness use absolute seat indices until the roster changes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
  const messages: string[] = []
  const seats: Member[] = Array.from({ length: 8 }, (_, i) => ({
    id: randomUUID(), forget() {},
    peer: { rtt: i * 19, close() {}, write(message) { if (!i) messages.push(JSON.stringify(message)) } }
  }))
  const [leader, other] = seats
  const party = new Party('ABCDEFGH', leader.id, catalog, choice(catalog, 'example', 'sides')!, host)
  t.after(() => party.dispose())
  const last = () => JSON.parse(messages.at(-1)!)
  for (const [i, player] of seats.entries()) party.add(player, 'Guest ' + i)
  party.act(leader.id, { type: 'launch' })
  const { base, room } = last()
  assert.equal(room.phase, 'loading')
  assert(base, 'Launching a map fixes a new loading reference')
  const matchId = room.match.id
  const bytes = Buffer.byteLength(messages.at(-1)!)
  for (const { id } of seats) party.act(id, { type: 'preparing', matchId, percent: 0 })
  t.mock.timers.tick(1000)
  const loading = seats.map(() => ({ step: 'prepare', percent: 0 }))
  assert.deepEqual(last(), { type: 'loading', base, ping: seats.map(() => null), ready: [], loading })
  assert(Buffer.byteLength(messages.at(-1)!) * 5 < bytes)
  party.act(other.id, { type: 'preparing', matchId, percent: 76 })
  party.act(seats[5].id, { type: 'ready', matchId })
  assert.deepEqual(last().ready, [5])
  assert.equal(last().loading[5], null)
  assert.equal(last().loading[1].percent, 76)
  const n = messages.length
  t.mock.timers.tick(1000)
  assert.equal(messages.length, n)
  const peer = other.peer!
  party.lost(other)
  assert.notEqual(last().base, base)
  assert.deepEqual(last().room.disconnected, [other.id])
  const away = last().base
  party.resume(other, peer)
  const back = last()
  assert(back.base && back.base !== away && back.base !== base)
  assert.deepEqual(back.room.ready, [seats[5].id])
  assert.equal(back.room.loading[other.id].percent, 76)
  party.refreshPing()
  assert.equal(last().type, 'loading')
  assert.equal(last().base, back.base)
  assert.deepEqual(last().ping, seats.map(p => p.peer!.rtt))
  assert.deepEqual(last().ready, [5])
  party.act(leader.id, { type: 'ready', matchId })
  assert.deepEqual(last().ready, [5, 0])
  party.act(leader.id, { type: 'return' })
  assert.equal(last().room.phase, 'lobby')
  assert.equal(last().base, undefined)
})

test('after everyone is ready, the game only hears about players still away when the worker starts', async t => {
  const events: string[] = []
  const host = new Host(match => {
    events.push('created ' + match.id)
    return {
      tickRate: 60, tick() {}, input() {},
      disconnect(id) { events.push('lost ' + id) },
      reconnect(id) { events.push('back ' + id) }
    }
  }, catalog.games)
  const peer = (): Peer => ({ rtt: 1, close() {}, write() {} })
  const member = (): Member => ({ id: randomUUID(), peer: peer(), forget() {} })
  const leader = member(), early = member(), late = member(), viewer = member()
  const party = new Party('ABCDEFGH', leader.id, catalog, choice(catalog, 'example', 'solo')!, host)
  t.after(() => party.dispose())
  party.add(leader, 'Leader')
  party.add(early, 'Early')
  party.add(late, 'Late')
  party.add(viewer, 'Viewer', undefined, true)
  party.act(leader.id, { type: 'launch' })
  const { room } = party
  const seats = [leader.id, early.id, late.id]
  const matchId = room.match!.id
  for (const id of seats) party.act(id, { type: 'ready', matchId })

  // The in-process host has created the game but queues its online report in a microtask.
  const created = 'created ' + matchId
  assert.deepEqual(events, [created])
  party.lost(early)
  party.resume(early, peer())
  party.lost(late)
  party.lost(viewer)
  assert.equal(room.phase, 'loading')
  assert.equal(room.startedAt, null)
  assert.deepEqual(room.ready, seats)
  assert.deepEqual(events, [created])

  await setImmediate()
  assert.equal(room.phase, 'playing')
  assert.deepEqual(room.disconnected, [late.id, viewer.id])
  assert.deepEqual(events, [created, 'lost ' + late.id])
  party.resume(late, peer())
  party.resume(viewer, peer())
  assert.deepEqual(room.disconnected, [])
  assert.deepEqual(room.seats, seats)
  assert.equal(room.match?.id, matchId)
  assert.deepEqual(events, [created, 'lost ' + late.id, 'back ' + late.id])
})

test('a refused start returns one full lobby instead of a final loading update', t => {
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
  t.mock.method(host, 'open', () => undefined)
  const id = randomUUID()
  const party = new Party('ABCDEFGH', id, catalog, choice(catalog, 'example', 'solo')!, host)
  t.after(() => party.dispose())
  const messages: string[] = []
  party.add({ id, forget() {}, peer: {
    rtt: 1, close() {}, write(message) { messages.push(JSON.stringify(message)) }
  } }, 'Host')
  party.act(id, { type: 'launch' })
  const matchId = party.room.match!.id
  party.act(id, { type: 'preparing', matchId, percent: 100 })
  const before = messages.length
  party.act(id, { type: 'ready', matchId })
  assert.equal(messages.length, before + 1)
  const back = JSON.parse(messages.at(-1)!)
  assert.equal(back.type, 'state')
  assert.equal(back.base, undefined)
  assert.equal(back.room.phase, 'lobby')
  assert.equal(back.room.match, null)
  assert.equal(back.room.loading, undefined)
  assert(back.room.note)
})

test('eight seats get a small absolute ping and score message, with full rooms on changes', async t => {
  let output!: AuthorityOutput
  const host = new Host((_match, sink) => {
    output = sink
    return { tickRate: 60, tick() {}, input() {} }
  }, catalog.games)
  const messages: string[] = []
  const seat = (i: number): Member => ({
    id: randomUUID(), forget() {},
    peer: { rtt: i * 29, close() {}, write(message) { if (!i) messages.push(JSON.stringify(message)) } }
  })
  const players = Array.from({ length: 8 }, (_, i) => seat(i))
  const [leader, other] = players
  const party = new Party('ABCDEFGH', leader.id, catalog, choice(catalog, 'example', 'sides')!, host)
  t.after(() => party.dispose())
  const last = () => JSON.parse(messages.at(-1)!)
  for (const [i, player] of players.entries()) party.add(player, 'Guest ' + i)
  party.act(leader.id, { type: 'setting', scope: 'map', id: 'mist', value: false })
  assert.equal(last().room.mapSettings.mist, false)
  party.act(leader.id, { type: 'launch' })
  for (const { id } of players) party.act(id, { type: 'ready', matchId: party.room.match!.id })
  await setImmediate()
  const start = last()
  assert.equal(start.room.phase, 'playing')
  const fullBytes = Buffer.byteLength(messages.at(-1)!)
  party.refreshPing()
  assert.equal(last().type, 'live')
  assert.equal(last().base, start.base)
  assert.deepEqual(last().ping, players.map(p => p.peer!.rtt))
  output.update({ [leader.id]: 7, [other.id]: 0 }, { sea: 2 })
  await setImmediate()
  const update = last()
  assert.equal(update.type, 'live')
  assert.equal(update.base, start.base)
  assert.deepEqual(update.ping, players.map(p => p.peer!.rtt))
  assert.deepEqual(update.scores, [7, 0, null, null, null, null, null, null])
  assert.deepEqual(update.teamScores, [null, 2])
  assert(Buffer.byteLength(messages.at(-1)!) * 10 < fullBytes)
  const peer: Peer = other.peer!
  party.lost(other)
  assert.deepEqual(last().room.disconnected, [other.id])
  const away = last().base
  assert.notEqual(away, start.base)
  party.resume(other, peer)
  assert.notEqual(last().base, away)
  assert.deepEqual(last().room.scores, { [leader.id]: 7, [other.id]: 0 })
  party.remove(other)
  const changed = last()
  assert.equal(changed.room.players.length, 7)
  assert.equal(changed.room.match.players.length, 8)
  leader.peer!.rtt = 18
  party.refreshPing()
  assert.equal(last().base, changed.base)
  assert.deepEqual(last().ping, [18, 58, 87, 116, 145, 174, 203])
  assert.deepEqual(last().scores, update.scores)
  party.act(leader.id, { type: 'return' })
  assert.equal(last().room.phase, 'lobby')
  assert.equal(last().room.match, null)
  assert.equal(last().base, undefined)
})
