import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaults } from '../../sdk/catalog.ts'
import { stateLimit, validScores, type Room } from '../../shared/protocol.ts'
import { noticeReader, readNotice } from '../../web/network/validate.ts'
import { catalog } from '../rooms/support.ts'

const selfId = 'c6053aa3-93ea-4163-b727-a68e95b28646'
const otherId = '4468b5e5-ac2d-4156-9ff3-1938e78a1092'
const game = catalog.games[0]
const map = game.maps[0]

function fixture() {
  const match = {
    gameId: game.id, mapId: map.id, gameSettings: defaults(game.settings), mapSettings: defaults(map.settings),
    players: [selfId, otherId].map((id, i) => ({ id, name: 'Guest ' + i, team: null, settings: defaults(game.playerSettings) })),
    hostId: selfId
  }
  const room: Room = {
    ...structuredClone(match), match: { ...match, id: '29332d97-a356-4e07-9cfd-c77100c856f3' },
    spectators: [], sittingOut: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: 'c82eee35-6718-409b-b4f3-6340f96c93da', addedById: selfId, addedBy: 'Guest 0',
      gameId: game.id, mapId: map.id }],
    phase: 'playing', code: 'ABCDEFGH', seats: [selfId, otherId], ready: [selfId, otherId], disconnected: [], ping: { [selfId]: 7, [otherId]: 0 },
    scores: { [selfId]: 1 }, teamScores: {}, startedAt: 123, result: null, note: ''
  }
  return room
}

function state(room: unknown) {
  return readNotice(catalog, JSON.stringify({ type: 'state', selfId, room }))
}

test('a guest rejects inconsistent queue entries, forged shapes and impossible countdowns', () => {
  const room = fixture()
  const [head] = room.queue
  const second = { ...head, id: crypto.randomUUID(), addedById: crypto.randomUUID(), gameId: 'other', mapId: 'race' }
  assert(state({ ...room, queue: [head, second] }), 'the person who added a future round may have left')
  for (const queue of [undefined, false, [], [null], [head, head], [second], [{ ...head, id: null }],
    [head, { ...second, addedBy: '' }], [head, { ...second, addedById: 'anonymous' }],
    [head, { ...second, secret: 'private' }], [head, { ...second, modeId: 'pairs' }],
    [head, { ...second, mapId: 'solo' }], Array.from({ length: 33 }, () => ({ ...head, id: crypto.randomUUID() }))]) {
    assert.equal(state({ ...room, queue }), null)
  }
  assert.equal(state({ ...room, autoNext: 1 }), null)
  assert.equal(state({ ...room, autoNext: true, advanceAt: 123 }), null)
  const result = { match: room.match, scores: room.scores, teamScores: {}, winner: selfId }
  const lobby = { ...room, phase: 'lobby', ready: [], match: null, startedAt: null, scores: {}, result, autoNext: true, advanceAt: 123 }
  assert(state(lobby), 'clients may have a different clock')
  for (const patch of [{ result: null }, { advanceAt: -1 }, { advanceAt: 1.5 }, { advanceAt: '1000' }, { autoNext: false }]) {
    assert.equal(state({ ...lobby, ...patch }), null)
  }
})

test('viewers must be distinct members outside the seats of a game that opted in', () => {
  const room = fixture()
  const lobby = { ...room, phase: 'lobby', ready: [], match: null, startedAt: null, scores: {}, seats: [selfId] }
  assert(state({ ...lobby, spectators: [otherId], sittingOut: [otherId] }))
  assert(state({ ...lobby, spectators: [otherId], sittingOut: [otherId], disconnected: [otherId] }))
  for (const spectators of [undefined, null, false, {}, [selfId], [crypto.randomUUID()], [otherId, otherId]]) {
    assert.equal(state({ ...lobby, spectators }), null)
  }
  const unlisted = { ...catalog, games: [{ ...game, spectators: undefined }] }
  assert.equal(readNotice(unlisted, JSON.stringify({ type: 'state', selfId, room: { ...lobby, spectators: [otherId], sittingOut: [otherId] } })), null)
  assert.equal(state({ ...room, spectators: [otherId], sittingOut: [otherId] }), null)
})

test('a guest accepts only connected members’ lobby reports for a selected map', () => {
  const playing = fixture()
  const lobby = { ...playing, phase: 'lobby', ready: [], match: null, startedAt: null, scores: {} }
  for (const status of ['missing', 'ready', { percent: 0 }, { percent: 100 }]) {
    assert(state({ ...lobby, readyUp: [otherId], downloads: { [otherId]: status } }))
  }
  assert.equal(state({ ...lobby, readyUp: [selfId] }), null)
  assert.equal(state({ ...lobby, readyUp: [otherId, otherId] }), null)
  assert.equal(state({ ...lobby, seats: [selfId], readyUp: [otherId] }), null)
  assert(state({ ...lobby, seats: [selfId], downloads: { [otherId]: 'ready' } }))
  for (const readyUp of [null, {}, false, [selfId, selfId], [otherId], ['unknown']]) {
    assert.equal(state({ ...lobby, disconnected: [otherId], readyUp }), null)
  }
  for (const downloads of [null, [], false, { unknown: 'ready' }, { [selfId]: 'done' }, { [selfId]: { percent: 0, other: 1 } },
    { [selfId]: { percent: 0.1 } }, { [selfId]: { percent: 101 } }, { [otherId]: 'ready' }]) {
    assert.equal(state({ ...lobby, disconnected: [otherId], downloads }), null)
  }
  const empty = { ...lobby, queue: [], mapId: undefined, gameId: undefined, gameSettings: {}, mapSettings: {},
    seats: [], players: lobby.players.map(p => ({ ...p, settings: {} })) }
  assert(state(empty))
  for (const room of [empty, playing]) {
    assert.equal(state({ ...room, readyUp: [selfId] }), null)
    assert.equal(state({ ...room, downloads: { [otherId]: 'ready' } }), null)
  }
})

test('a guest verifies actual rules even when two modes have identical fields', () => {
  const room = fixture()
  room.queue[0].modeId = room.modeId = room.modePreference = room.match!.modeId = 'dash'
  assert(state(room))
  for (const change of [
    { modeId: null }, { modeId: undefined }, { modeId: 'absent' }, { modePreference: undefined },
    { modePreference: 'pairs' }, { modePreference: 1 }, { teamPolicy: null }, { teamPolicy: 'odd' }
  ]) assert.equal(state({ ...room, ...change }), null)
  for (const change of [{ modeId: undefined }, { modeId: null }, { modeId: 'absent' },
    { teamPolicy: 'keep' }, { modePreference: 'dash' }]) {
    assert.equal(state({ ...room, match: { ...room.match, ...change } }), null)
  }
  const fallback = fixture()
  fallback.queue[0].mapId = fallback.mapId = fallback.match!.mapId = 'duel'
  fallback.modePreference = 'dash'
  assert(state(fallback))
  assert.equal(state({ ...fallback, modePreference: 'unknown' }), null)
  assert.equal(state({ ...fallback, modeId: 'dash', match: { ...fallback.match, modeId: 'dash' } }), null)
})

test('shuffled teams, computers, live columns and old results belong to the frozen mode', () => {
  const room = fixture()
  room.queue[0].modeId = room.modeId = room.modePreference = room.match!.modeId = 'pairs'
  room.teamPolicy = 'shuffle'
  room.mapSettings = room.match!.mapSettings = { laps: 2 }
  room.players[0].team = room.match!.players[0].team = 'sun'
  room.players[1].team = room.match!.players[1].team = 'sea'
  room.computerPlayers = [{ id: 'bot-1', name: 'Iris', team: 'sea' }]
  const base = room.match!.id
  const read = noticeReader(catalog)
  assert(read(JSON.stringify({ type: 'state', selfId, room, base })))
  const update = { type: 'live', base, ping: [4, 9], scores: [1, null, 2], teamScores: [1, 2] }
  const live = read(JSON.stringify(update))
  assert(live?.type === 'state')
  assert.deepEqual(live.room.teamScores, { sun: 1, sea: 2 })
  assert.equal(read(JSON.stringify({ ...update, teamScores: [] })), null)
  assert.equal(state({ ...room, computerPlayers: [{ id: 'bot-1', name: 'Iris', team: null }] }), null)
  const unbalanced = structuredClone(room)
  unbalanced.players[1].team = unbalanced.match!.players[1].team = 'sun'
  assert.equal(state(unbalanced), null)
  // A departure changes only the current room, never the original draw.
  const remaining = { ...room, players: room.players.slice(0, 1), seats: [selfId], ready: [selfId], ping: { [selfId]: 7 } }
  assert(state(remaining))
  const result = { match: room.match, computerPlayers: room.computerPlayers, scores: { 'bot-1': 2 },
    teamScores: { sea: 2 }, winner: 'sea', stats: { 'bot-1': { passes: 1 } } }
  const lobby = { ...fixture(), phase: 'lobby', ready: [], match: null, startedAt: null, scores: {}, result }
  assert(state(lobby))
  assert.equal(state({ ...lobby, result: { ...result, match: { ...room.match, modeId: 'dash' } } }), null)
  assert.equal(state({ ...lobby, result: { ...result, stats: { 'bot-1': { mystery: 1 } } } }), null)
})

test('empty parties use no game, map, team, settings or match seats', () => {
  const room = fixture()
  delete room.gameId
  delete room.mapId
  Object.assign(room, {
    gameSettings: {}, mapSettings: {}, match: null, phase: 'lobby', seats: [], queue: [], ready: [],
    scores: {}, startedAt: null, players: room.players.map(p => ({ ...p, settings: {} }))
  })
  assert(state(room))
  for (const patch of [
    { gameId: game.id }, { mapId: map.id }, { modeId: 'pairs' }, { gameId: null },
    { seats: [selfId] }, { seats: null }, { gameSettings: { minutes: 3 } }, { mapSettings: { mist: false } },
    { players: fixture().players }, { players: [{ ...room.players[0], team: 'sun' }, room.players[1]] },
    { phase: 'loading', match: fixture().match }
  ]) assert.equal(state({ ...room, ...patch }), null, JSON.stringify(patch))
})

test('neither a ready seat nor its loading progress can belong to a waiting member', () => {
  const room = fixture()
  room.phase = 'loading'
  room.startedAt = null
  room.ready = []
  room.scores = {}
  room.seats = [otherId]
  room.match!.players.shift()
  room.match!.hostId = otherId
  assert(state(room))
  assert.equal(state({ ...room, ready: [selfId] }), null)
  assert.equal(state({ ...room, loading: { [selfId]: { step: 'prepare', percent: 30 } } }), null)
  assert.equal(state({ ...room, seats: [selfId] }), null)
})

test('guests check the complete frozen match before handing it to a game', () => {
  const valid = fixture()
  assert.deepEqual(state(valid), { type: 'state', selfId, room: valid })
  const changes: ((r: Room) => void)[] = [
    r => { Object.assign(r, { token: 'private' }) },
    r => { Object.assign(r.match!, { extra: 'private' }) },
    r => { Object.assign(r.players[1], { token: 'private' }) },
    r => { r.players[0].name = 'Another name' },
    r => { r.match!.players[0].settings.kit = 'swift' },
    r => { r.gameSettings.minutes = 7 },
    r => { r.mapSettings.mist = false },
    r => { r.players[1].team = 'sun' },
    r => { r.match!.players[1].id = selfId },
    r => { r.ping[otherId] = -1 },
    r => { r.ping[otherId] = 4.5 },
    r => { delete r.ping[selfId] },
    r => { r.disconnected = [selfId] },
    r => { r.seats.reverse() },
    r => { r.seats = [selfId, selfId] },
    r => { r.seats = [selfId, 'absent'] },
    r => { r.seats = [selfId] },
    r => { r.ready = [selfId, selfId] },
    r => { r.ready = [selfId] },
    r => { r.startedAt = null },
    r => { r.scores['bot-1'] = 1 },
    r => { r.teamScores.unknown = 3 },
    r => { r.match!.gameId = 'other' },
    r => { r.match!.mapId = 'missing' },
    r => { r.match!.id = '' }
  ]
  for (const change of changes) {
    const room = fixture()
    change(room)
    assert.equal(state(room), null, String(change))
  }
})

test('optional loading milestones only describe real unfinished seats during loading', () => {
  const room = fixture()
  room.phase = 'loading'
  room.startedAt = null
  room.scores = {}
  room.ready = [selfId]
  const valid = { [otherId]: { step: 'prepare', percent: 0 } }
  assert.ok(state(room))
  for (const step of ['download', 'prepare']) for (const percent of [0, 7, 100]) {
    const current = { ...room, loading: { [otherId]: { step, percent } } }
    assert.deepEqual(state(current), { type: 'state', selfId, room: current })
  }
  const invalid = [null, [], 48, 'prepare', { step: 'download' }, { percent: 1 },
    { step: 'verify', percent: 90 }, { step: 'prepare', percent: 32, text: 'extra' },
    ...[-1, 101, 6.25, null, false, '0'].map(percent => ({ step: 'download', percent }))]
  for (const loading of [null, [], false, { missing: valid[otherId] }, { [selfId]: valid[otherId] },
    ...invalid.map(value => ({ [otherId]: value }))]) {
    assert.equal(state({ ...room, loading }), null, JSON.stringify(loading))
  }
  assert.equal(state({ ...fixture(), loading: valid }), null)
  const lobby = { ...room, phase: 'lobby', ready: [], match: null }
  assert.ok(state(lobby))
  assert.equal(state({ ...lobby, loading: valid }), null)
})

test('loading updates replace all columns and respect the current roster', () => {
  const read = noticeReader(catalog)
  const base = '1c2a00c3-85e3-49ec-8e74-88bd546ad997'
  const room = { ...fixture(), phase: 'loading', ready: [], startedAt: null, scores: {} }
  const full = { type: 'state', selfId, base, room }
  const zero = { step: 'prepare', percent: 0 }
  const notice = { type: 'loading', base, ping: [null, 0], ready: [1], loading: [zero, null] }
  const first = JSON.stringify(notice)
  const last = JSON.stringify({ ...notice, ready: [1, 0], loading: [null, null], ping: [2, 0] })
  assert.equal(read(first), null)
  const initial = read(JSON.stringify(full))
  assert(initial?.type === 'state', 'Full loading state with a reference')
  initial.room.players.reverse()
  const next = read(first)
  assert(next?.type === 'state', 'Seat indices name players in the full room')
  assert.deepEqual(next.room, {
    ...room, ping: { [selfId]: null, [otherId]: 0 }, ready: [otherId], loading: { [selfId]: zero }
  })
  const fresh = noticeReader(catalog)
  assert(fresh(JSON.stringify(full)), 'First full state after reconnect')
  const expected = { ...room, ping: { [selfId]: 2, [otherId]: 0 }, ready: [otherId, selfId] }
  assert.deepEqual(read(last), { type: 'state', selfId, room: expected })
  assert.deepEqual(fresh(last), { type: 'state', selfId, room: expected })
  assert.deepEqual(next.room.loading, { [selfId]: zero })
  assert(read(JSON.stringify({ ...full, base: room.match!.id })))
  assert.equal(read(first), null)
  assert(read(JSON.stringify({ ...full, room: fixture() })))
  assert.equal(read(first), null)
  assert(read(JSON.stringify(full)))
  assert.equal(read(JSON.stringify({ type: 'live', base, ping: [1, 0], scores: [1, 1], teamScores: [] })), null)
})

test('loading updates reject malformed columns and reports from ready seats', () => {
  const room = { ...fixture(), phase: 'loading', ready: [], startedAt: null, scores: {} }
  const base = room.match!.id
  const full = JSON.stringify({ type: 'state', selfId, base, room })
  const report = { step: 'download', percent: 100 }
  const notice = { type: 'loading', base, ping: [7, 0], ready: [0], loading: [null, report] }
  for (const change of [
    { base: undefined }, { extra: 'unexpected' }, { ready: [0, 0] }, { ready: [0, 1, 0] },
    { ready: [1] }, { ready: [-1] }, { ready: [0.5] }, { ready: [2] }, { ready: ['0'] }, { ready: {} },
    { loading: [null] }, { loading: [null, report, null] }, { loading: undefined }, { loading: [null, {}] },
    { loading: [null, { ...report, percent: 101 }] }, { loading: [null, { ...report, name: 'other' }] },
    { ping: [] }, { ping: [null, '0'] }, { ping: [null, -1] }
  ]) {
    const read = noticeReader(catalog)
    assert(read(full), 'Loading state before testing invalid columns')
    assert.equal(read(JSON.stringify({ ...notice, ...change })), null, JSON.stringify(change))
    assert.equal(read(JSON.stringify(notice)), null)
  }
})

test('live values are complete replacements bound to the latest full playing room', () => {
  const read = noticeReader(catalog)
  const base = '1c2a00c3-85e3-49ec-8e74-88bd546ad997'
  const room = fixture()
  room.computerPlayers = [{ id: 'bot-1', name: 'Iris', team: null }]
  const full = JSON.stringify({ type: 'state', selfId, room, base })
  const live = { type: 'live', base, ping: [6, null], scores: [null, 0, 1.5], teamScores: [] }
  const text = JSON.stringify(live)
  assert.equal(read(text), null)
  const original = read(full)
  assert(original?.type === 'state')
  assert.deepEqual(original, { type: 'state', selfId, room })
  original.room.players[0].name = 'Local edit'
  const latest = read(text)
  assert(latest?.type === 'state')
  assert.deepEqual(latest.room, {
    ...room, ping: { [selfId]: 6, [otherId]: null }, scores: { [otherId]: 0, 'bot-1': 1.5 }
  })
  // The host may clear every score and a late reader may have missed an update.
  const cleared = JSON.stringify({ ...live, scores: [null, null, null] })
  const other = noticeReader(catalog)
  other(full)
  const next = read(cleared)
  assert(next?.type === 'state')
  assert.deepEqual(next.room.scores, {})
  assert.deepEqual(next, other(cleared))
  assert.deepEqual(latest.room.scores, { [otherId]: 0, 'bot-1': 1.5 })
  assert(read(JSON.stringify({ type: 'state', selfId, room, base: room.match!.id })))
  assert.equal(read(text), null)
  assert(read(full))
  assert(read(JSON.stringify({ type: 'session', token: 'a'.repeat(43) })))
  assert.equal(read(text), null)
  assert(read(full))
  assert(read(JSON.stringify({ type: 'state', selfId, room })))
  assert.equal(read(text), null)
})

test('live updates reject invalid columns, unknown fields and an absent or malformed reference', () => {
  const room = fixture()
  const base = room.match!.id
  const full = { type: 'state', selfId, room, base }
  const update = { type: 'live', base, ping: [5, 6], scores: [10, 4], teamScores: [] }
  for (const change of [
    { base: undefined }, { base: selfId }, { extra: 'unexpected' }, { scores: {} }, { scores: [0] },
    { scores: [0, true] }, { scores: [0, 1, 2] }, { scores: [0, '1'] }, { scores: [[], 0] },
    { ping: [] }, { ping: [1, 2.5] }, { ping: [-1, null] }, { ping: [1, 2, 3] }, { ping: [null, 2 ** 53] },
    { teamScores: [0] }, { teamScores: undefined }
  ]) {
    const read = noticeReader(catalog)
    assert(read(JSON.stringify(full)))
    assert.equal(read(JSON.stringify({ ...update, ...change })), null, JSON.stringify(change))
  }
  const read = noticeReader(catalog)
  assert.equal(read(JSON.stringify({ ...full, base: 'bad' })), null)
  assert(read(JSON.stringify(full)))
  assert.equal(read(JSON.stringify(update).replace('[10,4]', '[1e400,4]')), null)
})

test('loading cannot contain scores or transfer the frozen host', () => {
  const room = { ...fixture(), phase: 'loading', ready: [], startedAt: null, scores: {} }
  assert(state(room))
  assert(!state({ ...room, scores: { [selfId]: 1 } }))
  assert(!state({ ...room, hostId: otherId }))
})

test('untrusted controls stay bounded and expose only public fields', () => {
  const error = { type: 'error', code: 'other', message: 'Please retry.' }
  assert.deepEqual(readNotice(catalog, JSON.stringify({ ...error, token: 'private' })), error)
  for (const text of ['{', 'null', '[]', '{}', '{"type":"other"}', '{"type":"session","token":"short"}',
    '{"type":"error","code":"unexpected","message":"no"}',
    JSON.stringify({ type: 'pulse', extra: '🌱'.repeat(Math.ceil(stateLimit / 4)) })]) {
    assert.equal(readNotice(catalog, text), null)
  }
  for (const object of [new Date(0), new Map(), new Uint8Array(), [], null, { [selfId]: Infinity }]) {
    assert(!validScores(object, [{ id: selfId }]))
  }
})
