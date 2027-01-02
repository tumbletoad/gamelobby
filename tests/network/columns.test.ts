import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import { test, type TestContext } from 'node:test'
import { defaults, statColumns, type Catalog, type Game, type Match, type Setting } from '../../sdk/catalog.ts'
import { validateGame } from '../../scripts/manifest.ts'
import { Host, type Dispatch } from '../../server/room/host.ts'
import type { ReportToHost } from '../../server/room/simulation.ts'
import { budget } from '../../relay/operator-limits.ts'
import { Party, type Member, type Peer } from '../../server/room/party.ts'
import { link } from '../../server/room/transport.ts'
import { stateEncoder } from '../../server/room/state.ts'
import { controlLimit, stateLimit, validResult, type Room, type SelectedRoom } from '../../shared/protocol.ts'
import { noticeReader, readNotice } from '../../web/network/validate.ts'

// Test the edges of the authoring API together. A legal selection can be
// small enough to submit but too big to repeat by name for every participant.
const decimal = -0.0000012345678901234567
const choice = '🌄'.repeat(64)
const field = (name: string, n: number) => (name + n).padEnd(48, 's')
function course(id: string, kind: 'choice' | 'number', west = 'w', teamCount = 64): Game {
  const settings = Array.from({ length: 32 }, (_, i): Setting => {
    const key = { id: field(id, i), label: 'Position ' + i }
    return kind === 'choice'
      ? { ...key, kind, default: choice, options: [{ label: 'East', value: choice }, { label: 'West', value: west }] }
      : { ...key, kind, default: decimal, min: decimal, max: 0, step: -decimal }
  })
  const stats = Array.from({ length: 32 }, (_, i) => ({ id: field(id + 'mark', i), label: 'Mark ' + i }))
  const teams = Array.from({ length: teamCount }, (_, i) => ({ id: field('team', i), name: 'Team ' + i, color: '#123456' }))
  const game = validateGame({
    id, protocolVersion: 2, version: '1.0.0', genre: 'Race', name: id, description: 'Racing', image: 'game.png',
    playerSettings: settings, localSettings: [], settings, stats: stats.slice(0, 3),
    maps: [{ id: 'course', name: 'Course', format: 'Relay', description: 'Pass the flag', image: 'map.png',
      settings, teams, stats: stats.slice(3), minPlayers: 1, maxPlayers: 64 }]
  })
  return { ...game, coreBytes: 123, maps: game.maps.map(m => ({ ...m, bytes: 42 })) }
}

const one = course('ridge', 'choice'), two = course('lake', 'number')
const catalog: Catalog = { games: [one, two], protocolVersion: 2, revision: 'tests' }
function lobby(game: Game): SelectedRoom {
  const map = game.maps[0]
  const players = map.teams.map(({ id }, i) => ({
    id: randomUUID(), team: id, name: String(i).padStart(2, '0') + '🏔'.repeat(22), settings: defaults(game.playerSettings)
  }))
  return {
    code: 'ABCDEFGH', phase: 'lobby', players, seats: players.map(p => p.id), hostId: players[0].id, match: null, result: null,
    spectators: [], sittingOut: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: randomUUID(), gameId: game.id, mapId: map.id, addedById: players[0].id, addedBy: players[0].name }],
    gameId: game.id, mapId: map.id, gameSettings: defaults(game.settings), mapSettings: defaults(map.settings),
    scores: {}, teamScores: {}, ready: [], disconnected: [], startedAt: null, note: '',
    ping: Object.fromEntries(players.map(p => [p.id, null]))
  }
}

function final(game: Game) {
  const { hostId, players, gameId, mapId, gameSettings, mapSettings } = lobby(game)
  const match = { id: randomUUID(), hostId, players, gameId, mapId, gameSettings, mapSettings }
  const map = game.maps[0]
  const row = Object.fromEntries(statColumns(game, map).map(s => [s.id, decimal]))
  const scores = Object.fromEntries(players.map(p => [p.id, decimal]))
  const teamScores = Object.fromEntries(map.teams.map(t => [t.id, decimal]))
  const stats = Object.fromEntries(players.map(p => [p.id, { ...row }]))
  delete stats[hostId][game.stats![0].id]
  stats[hostId][map.stats![0].id] = 0
  return { match, scores, teamScores, stats, winner: players[1].id }
}

test('a full party can keep the previous results after changing its game and every seat', () => {
  for (const [current, previous] of [[one, two], [two, one], [two, two], [one, one]]) {
    const room = lobby(current)
    room.queue = Array.from({ length: 32 }, () => ({ ...room.queue[0], id: randomUUID() }))
    room.readyUp = room.seats.filter(id => id !== room.hostId)
    room.downloads = Object.fromEntries(room.seats.map(id => [id, { percent: 100 }]))
    const { id, name, settings } = room.players[1]
    const submit = { type: 'create', gameId: current.id, mapId: room.mapId, name, settings }
    assert(Buffer.byteLength(JSON.stringify(submit)) < controlLimit)
    room.result = final(previous)
    assert(validResult(room.result, previous, previous.maps[0]))
    const original = structuredClone(room)
    assert(Buffer.byteLength(JSON.stringify(room)) > stateLimit)
    const send = stateEncoder(catalog, room).message
    for (const selfId of [room.hostId, id]) {
      const text = send(selfId)
      assert(Buffer.byteLength(text) <= stateLimit)
      assert.deepEqual(readNotice(catalog, text), { type: 'state', selfId, room: original })
    }
    assert.deepEqual(room, original)
  }
})

test('compressed settings restore exact choices and the base for subsequent progress', () => {
  const room = lobby(one)
  const { hostId, players, gameId, mapId, gameSettings, mapSettings } = room
  players[3].settings[one.playerSettings[0].id] = 'w'
  room.phase = 'loading'
  room.match = { id: randomUUID(), hostId, players, gameId, mapId, gameSettings, mapSettings }
  const base = randomUUID()
  const read = noticeReader(catalog)
  const text = stateEncoder(catalog, room, base).message(hostId)
  assert.deepEqual(read(text), { type: 'state', selfId: hostId, room })
  for (const index of [-1, 1, 64, 0.1, '0', null]) {
    const changed = JSON.parse(text)
    changed.room.seats[0] = index
    assert.equal(readNotice(catalog, JSON.stringify(changed)), null)
  }
  const missing = JSON.parse(text)
  missing.room.ping.pop()
  assert.equal(readNotice(catalog, JSON.stringify(missing)), null)
  const ping = players.map(() => null)
  const loading = players.map(() => null)
  const ready = [players[1].id]
  assert.deepEqual(read(JSON.stringify({ type: 'loading', base, ready: [1], loading, ping })),
    { type: 'state', selfId: hostId, room: { ...room, ready } })
  for (const wrong of [[], [3], [-1], [1.5], ['0'], [null]]) {
    const changed = JSON.parse(text)
    changed.room.players[0].settings.splice(0, 1, ...wrong)
    assert.equal(readNotice(catalog, JSON.stringify(changed)), null)
  }
})

test('a compact score row still belongs to exactly one frozen map', () => {
  const room = lobby(one)
  room.result = final(two)
  const text = stateEncoder(catalog, room).message(room.hostId)
  const changed = JSON.parse(text)
  const row = changed.room.result.stats[room.result.match.hostId]
  row.push(7)
  assert.equal(readNotice(catalog, JSON.stringify(changed)), null)
  row.pop()
  row[0] = '7'
  assert.equal(readNotice(catalog, JSON.stringify(changed)), null)
})

test('one map can use different compact columns for a new selection and its previous result', () => {
  const game = structuredClone(one)
  game.maps[0].modeName = 'Relay'
  game.maps[0].modes = [{
    id: 'sprint', name: 'Sprint', description: 'A quick race.', format: 'Solo', teams: [],
    settings: [{ id: 'route', label: 'Route', kind: 'choice', default: 'east',
      options: [{ label: 'East', value: 'east' }, { label: 'West', value: 'west' }] }],
    stats: [{ id: 'laps', label: 'Laps' }]
  }]
  const shelf = { ...catalog, games: [game] }
  const room = lobby(game)
  const { hostId, gameId, mapId, gameSettings } = room
  const match: Match = { id: randomUUID(), hostId, gameId, mapId, gameSettings, modeId: 'sprint',
    players: room.players.map(p => ({ ...p, team: null })), mapSettings: { route: 'west' } }
  room.result = { match, winner: hostId, scores: { [hostId]: 7 }, teamScores: {}, stats: { [hostId]: { laps: 2 } } }
  const previous = stateEncoder(shelf, room).message(hostId)
  const raw = JSON.parse(previous)
  assert.equal(raw.type, 'columns')
  assert.deepEqual(raw.room.result.match.mapSettings, [1])
  assert.deepEqual(raw.room.result.stats[hostId], [null, null, null, 2])
  assert.deepEqual(readNotice(shelf, previous), { type: 'state', selfId: hostId, room })
  raw.room.result.match.modeId = 'unknown'
  assert.equal(readNotice(shelf, JSON.stringify(raw)), null)

  const next: Room = { ...room, modeId: 'sprint', modePreference: 'sprint', players: match.players,
    queue: room.queue.map(item => ({ ...item, modeId: 'sprint' })),
    mapSettings: match.mapSettings, result: final(game) }
  assert.deepEqual(readNotice(shelf, stateEncoder(shelf, next).message(hostId)),
    { type: 'state', selfId: hostId, room: next })
  const playing: Room = { ...next, phase: 'playing', match, ready: next.players.map(p => p.id), startedAt: 12, result: null }
  const base = randomUUID()
  const read = noticeReader(shelf)
  assert.deepEqual(read(stateEncoder(shelf, playing, base).message(hostId)),
    { type: 'state', selfId: hostId, room: playing })
  const empty = match.players.map(() => null)
  assert(read(JSON.stringify({ type: 'live', base, ping: empty, scores: empty, teamScores: [] })))
})

test('two actual room peers get the same large result addressed to their own seats', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
  const hostId = randomUUID()
  const party = new Party('ABCDEFGH', hostId, catalog, { game: two, map: two.maps[0] }, host)
  t.after(() => party.dispose())
  const sent = new Map<string, string>()
  function add(id: string) {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0,
      send(text: string) { sent.set(id, text) },
      close(code: number) { assert.fail('Unexpected close ' + code) },
      ping() {}
    })
    t.after(() => socket.emit('close'))
    party.add({ id, peer: link(socket as unknown as WebSocket), forget() {} }, 'Guest ' + sent.size)
  }
  add(hostId)
  assert.equal(JSON.parse(sent.get(hostId)!).type, 'state')
  party.room.result = final(one)
  add(randomUUID())
  // The joining player gets the state immediately. The first can be paced.
  t.mock.timers.tick(500)
  assert.equal(sent.size, 2)
  for (const [selfId, text] of sent) {
    assert.equal(JSON.parse(text).type, 'columns')
    assert.deepEqual(readNotice(catalog, text), { type: 'state', selfId, room: party.room })
  }
})

test('restoring saved choices for a large party fits one internet guest stream', t => {
  restore(t, one, { seats: 64, fields: 4, spacing: 5, previous: true, west: 'w' })
})

test('tiny column indices still get paced when forty people restore all choices at once', t => {
  const west = '🌅'.repeat(64)
  const race = course('sprint', 'choice', west, 0)
  restore(t, race, { seats: 40, fields: 32, spacing: 0, previous: false, west })
})

function restore(t: TestContext, game: Game, options: {
  seats: number, fields: number, spacing: number, previous: boolean, west: string
}) {
  const shelf: Catalog = { ...catalog, games: [game, two] }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const allowance = budget(2 ** 20, 2 ** 23)
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), shelf.games)
  const players = lobby(two).players.slice(0, options.seats)
  const hostId = players[0].id
  const party = new Party('ABCDEFGH', hostId, shelf, { game: two, map: two.maps[0] }, host)
  t.after(() => party.dispose())
  let observed = '', count = 0, restoring = false
  const guest: Peer = {
    rtt: null, close() {},
    write(message, text) {
      if (!restoring || message instanceof Uint8Array || message.type !== 'state') return
      observed = text ?? JSON.stringify(message)
      assert(allowance(Buffer.byteLength(observed)), `Ran out of relay allowance after ${count} updates of ${Buffer.byteLength(observed)} bytes`)
      count++
    }
  }
  for (const [i, p] of players.entries()) {
    party.add({ id: p.id, peer: p.id === hostId ? guest : undefined, forget() {} }, String(i))
  }
  restoring = true
  if (options.previous) party.room.result = final(two)
  party.act(hostId, { type: 'select', gameId: game.id, mapId: game.maps[0].id })
  if (!options.previous) {
    assert.equal(JSON.parse(observed).type, 'columns')
    assert(Buffer.byteLength(JSON.stringify(JSON.parse(observed).room)) + 128 <= 8192, 'fit the unpaced size threshold')
  }
  const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  for (const p of players) {
    for (const field of game.playerSettings.slice(0, options.fields)) {
      assert.equal(party.act(p.id, { type: 'setting', scope: 'player', id: field.id, value: options.west }), undefined)
      advance(options.spacing)
    }
  }
  advance(500)
  assert(count > 1)
  assert.deepEqual(readNotice(shelf, observed), { type: 'state', selfId: hostId, room: party.room })
  const beforeSeats = count
  const last = players.at(-1)!
  for (let i = 0; i < 36; i++) {
    assert.equal(party.act(last.id, { type: 'seat', seated: i % 2 === 1 }), undefined)
    assert.equal(party.room.seats.includes(last.id), i % 2 === 1)
  }
  advance(500)
  assert(count - beforeSeats <= 2, 'sitting out follows the same pacing as taking a seat')
  assert.deepEqual(readNotice(shelf, observed), { type: 'state', selfId: hostId, room: party.room })
  // Launch commits the last edit immediately, before the next update is due.
  const key = game.playerSettings[0].id
  for (const value of [choice, options.west]) party.act(hostId, { type: 'setting', scope: 'player', id: key, value })
  assert.equal(party.act(hostId, { type: 'launch' }), undefined)
  const started = readNotice(shelf, observed)
  assert(started?.type === 'state')
  assert.equal(started.room.match?.players[0].settings[key], options.west)
  const before = count
  advance(500)
  assert.equal(count, before)
}

test('a guest stays in the room while forty players lose and regain a route', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), catalog.games)
  const { hostId, players } = lobby(two)
  const party = new Party('ABCDEFGH', hostId, catalog, { game: two, map: two.maps[0] }, host)
  t.after(() => party.dispose())
  const quiet: Peer = { rtt: null, write() {}, close() {} }
  const members: Member[] = players.map(p => ({ id: p.id, peer: quiet, forget() {} }))
  for (const [i, member] of members.entries()) party.add(member, players[i].name)
  advance(500)
  party.room.result = final(two)
  const allowance = budget(2 ** 20, 2 ** 23)
  let observed = '', count = 0
  members[1].peer = {
    ...quiet,
    write(message, text) {
      if (message instanceof Uint8Array || message.type !== 'state') return
      observed = text ?? JSON.stringify(message)
      assert(allowance(Buffer.byteLength(observed)), `Relay exhausted after ${count} messages of ${Buffer.byteLength(observed)} bytes`)
      count++
    }
  }
  const group = members.slice(2, 42)
  for (const member of group) {
    party.lost(member)
    advance(30)
  }
  assert(count > 0)
  for (const member of group) {
    let welcome = ''
    party.resume(member, { ...quiet, write: (_, text) => { welcome = text! } })
    assert.deepEqual(readNotice(catalog, welcome), { type: 'state', selfId: member.id, room: party.room })
    advance(30)
  }
  advance(500)
  assert.deepEqual(readNotice(catalog, observed), { type: 'state', selfId: members[1].id, room: party.room })
})

test('a waiting organizer leaving during worker startup retires their timer before play', t => {
  const game = course('route', 'choice', 'w', 0)
  const shelf: Catalog = { ...catalog, games: [game] }
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), shelf.games)
  const requests: string[] = []
  const dispatch: Dispatch = message => requests.push(message.type)
  let report!: ReportToHost
  t.mock.method(host, 'open', (_: Match, notify: ReportToHost) => { report = notify; return dispatch })
  const a = randomUUID(), b = randomUUID()
  const party = new Party('ABCDEFGH', a, shelf, { game, map: game.maps[0] }, host)
  t.after(() => party.dispose())
  const peer: Peer = { rtt: null, write() {}, close() {} }
  const organizer = { id: a, peer, forget() {} }
  party.add(organizer, 'Leader')
  party.add({ id: b, peer, forget() {} }, 'Pilot')
  assert.equal(party.act(a, { type: 'seat', seated: false }), undefined)
  assert.equal(party.act(a, { type: 'launch' }), undefined)
  assert.equal(party.act(b, { type: 'ready', matchId: party.room.match!.id }), undefined)
  assert.equal(party.room.phase, 'loading')
  party.remove(organizer)
  assert.equal(party.room.hostId, b)
  assert.deepEqual(requests, ['handoff'])
  report({ type: 'online' })
  assert.deepEqual(requests, ['handoff', 'start'])
})

test('a changing roster publishes a new base before more readiness or score indices', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const advance = () => { now += 500; t.mock.timers.tick(500) }
  const game = course('route', 'choice', 'w', 0)
  const shelf: Catalog = { ...catalog, games: [game] }
  const host = new Host(() => ({ tickRate: 60, tick() {}, input() {} }), shelf.games)
  let report!: ReportToHost
  t.mock.method(host, 'open', (_: Match, notify: ReportToHost) => { report = notify; return () => {} })
  const a = randomUUID(), b = randomUUID(), c = randomUUID()
  const party = new Party('ABCDEFGH', a, shelf, { game, map: game.maps[0] }, host)
  t.after(() => party.dispose())
  const seen = new Map<string, Room>()
  const published = () => JSON.parse(JSON.stringify(party.room))
  function peer(id: string): Peer {
    const read = noticeReader(shelf)
    return {
      rtt: 28, close() {},
      write(message, text) {
        const state = read(text ?? JSON.stringify(message))
        assert(state?.type === 'state')
        assert.equal(state.selfId, id)
        seen.set(id, state.room)
      }
    }
  }
  const members: Member[] = [a, b, c].map(id => ({ id, peer: peer(id), forget() {} }))
  for (const [i, member] of members.entries()) party.add(member, 'Pilot ' + i)
  assert.equal(party.act(a, { type: 'launch' }), undefined)
  const ready = { type: 'ready' as const, matchId: party.room.match!.id }
  party.lost(members[1])
  party.act(c, ready)
  seen.delete(b)
  party.resume(members[1], peer(b))
  assert.deepEqual(seen.get(b), published())
  party.act(b, ready)
  advance()
  assert.deepEqual(seen.get(a), published())
  assert.deepEqual(seen.get(b), published())
  party.act(a, ready)
  report({ type: 'online' })
  party.remove(members[2])
  report({ type: 'update', scores: { [c]: 1 }, teamScores: {} })
  party.refreshPing()
  advance()
  assert.deepEqual(seen.get(b), published())
  report({ type: 'update', scores: { [c]: 1, [a]: 2 }, teamScores: {} })
  assert.deepEqual(seen.get(a), published())
  assert.deepEqual(seen.get(b), published())
})

test('a guest rejoining in play sees the frozen humans and bots, then a live score update', () => {
  const race = structuredClone(one)
  race.playerSettings[2] = { id: 'help', kind: 'toggle', label: 'Help', default: false }
  const shelf: Catalog = { ...catalog, games: [race] }
  const room = lobby(race)
  const { hostId, players, gameId, mapId, gameSettings, mapSettings } = room
  const bot = { id: 'bot-glide', name: 'Glide', team: players.pop()!.team }
  room.seats.pop()
  room.ping = Object.fromEntries(players.map(p => [p.id, null]))
  room.phase = 'playing'
  room.startedAt = 123
  room.ready = players.map(p => p.id)
  room.computerPlayers = [bot]
  room.match = { id: randomUUID(), hostId, players, gameId, mapId, gameSettings, mapSettings }
  const read = noticeReader(shelf)
  const selfId = players[17].id
  const base = randomUUID()
  const text = stateEncoder(shelf, room, base).message(selfId)
  assert.deepEqual(read(text), { type: 'state', room, selfId })
  const scores = [...players.map(() => null), 5]
  const update = { type: 'live', base, ping: players.map(() => 11), scores, teamScores: scores.map(() => null) }
  const live = read(JSON.stringify(update))
  assert(live?.type === 'state')
  assert.deepEqual(live.room.scores, { [bot.id]: 5 })
  const finished = lobby(race)
  finished.result = { match: room.match, computerPlayers: [bot], scores: live.room.scores, teamScores: {}, winner: bot.id,
    stats: { [bot.id]: { [race.stats![0].id]: 3 } } }
  assert.deepEqual(read(stateEncoder(shelf, finished).message(finished.hostId)),
    { type: 'state', room: finished, selfId: finished.hostId })
})
