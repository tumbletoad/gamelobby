import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { AuthorityOutput } from '../../sdk/authority.ts'
import { Host } from '../../server/room/host.ts'
import { Party, choice, type Member, type Peer } from '../../server/room/party.ts'
import { catalog } from './support.ts'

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
