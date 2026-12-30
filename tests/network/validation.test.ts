import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaults } from '../../sdk/catalog.ts'
import { stateLimit, validScores, type Room } from '../../shared/protocol.ts'
import { readNotice } from '../../web/network/validate.ts'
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
    phase: 'playing', code: 'ABCDEFGH', ready: [selfId, otherId], disconnected: [], ping: { [selfId]: 7, [otherId]: 0 },
    scores: { [selfId]: 1 }, teamScores: {}, startedAt: 123, result: null, note: ''
  }
  return room
}

function state(room: unknown) {
  return readNotice(catalog, JSON.stringify({ type: 'state', selfId, room }))
}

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
