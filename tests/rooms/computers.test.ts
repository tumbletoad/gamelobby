import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Authority, AuthorityOutput, ComputerPlayer } from '../../sdk/authority.ts'
import { validRoundInfo, type Room } from '../../shared/protocol.ts'
import { readNotice } from '../../web/network/validate.ts'
import { catalog, launch, lobby, play, state } from './support.ts'

const bot: ComputerPlayer = { id: 'bot-3', name: 'Iris', team: null }
const invalid = [
  null, {}, [null], Array(8).fill(null).map((_, i) => ({ ...bot, id: 'bot-' + i })),
  [bot, bot], [{ ...bot, id: 'Guest' }], [{ ...bot, id: 'bot-' }], [{ ...bot, id: 'bot-' + 'a'.repeat(33) }],
  [{ ...bot, name: '' }], [{ ...bot, name: '  No' }], [{ ...bot, team: 'sun' }], [{ ...bot, settings: {} }]
]

function accepts(room: Room) {
  return !!readNotice(catalog, JSON.stringify({ type: 'state', selfId: room.hostId, room }))
}

test('computers can score, win and have stats without gaining seats, settings or profiles', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const roster = [{ ...bot }]
  let out!: AuthorityOutput
  const { leader, clients } = await lobby(t, 1, (_, sink) => {
    out = sink
    return { tickRate: 60, tick() {}, input() {}, computerPlayers: roster, practice: false }
  })
  await play(clients)
  roster[0].id = 'bot-new'
  out.update({ 'bot-new': 42 })
  assert.deepEqual(await leader.drain(), [])
  assert.match(String(warn.mock.calls[0].arguments[0]), /Ignored invalid player or team scores/)
  const scores = { [leader.id]: 1, [bot.id]: 3 }
  out.finish(scores, {}, bot.id, { [bot.id]: { jumps: 5 } })
  const lobbyRoom = await state(clients, 'lobby')
  const result = lobbyRoom.result!
  assert.equal(result.winner, bot.id)
  assert.deepEqual(result.computerPlayers, [bot])
  assert.equal(result.practice, false)
  assert.deepEqual(result.scores, scores)
  assert.deepEqual(result.stats, { [bot.id]: { jumps: 5 } })
  assert.deepEqual(result.match.players, lobbyRoom.players)
  assert.equal(lobbyRoom.computerPlayers, undefined)
  assert.equal(lobbyRoom.practice, undefined)
  assert.equal(lobbyRoom.players.length, 1)
  assert(!accepts({ ...lobbyRoom, computerPlayers: [bot] }))
  for (const computerPlayers of invalid) {
    assert(!accepts({ ...lobbyRoom, result: { ...result, computerPlayers: computerPlayers as ComputerPlayer[] } }))
  }
  for (const change of [{ practice: true }, { winner: 'bot-new' }, { scores: { 'bot-new': 2 } },
    { stats: { 'bot-new': {} } }, { stats: { [bot.id]: { unknown: 1 } } }]) {
    assert(!accepts({ ...lobbyRoom, result: { ...result, ...change } }))
  }
})

test('practice is declared explicitly and cannot return a winner', async t => {
  let out!: AuthorityOutput
  const { clients, leader } = await lobby(t, 1, (_, sink) => {
    out = sink
    return { tickRate: 60, tick() {}, input() {}, practice: true }
  })
  await play(clients)
  out.update({ [leader.id]: 1 })
  const playing = await state(clients, 'playing')
  assert.equal(playing.practice, true)
  assert(!accepts({ ...playing, practice: 1 as unknown as boolean }))
  out.finish({ [leader.id]: 2 })
  const back = await state(clients, 'lobby')
  assert.equal(back.result?.practice, true)
  assert.equal(back.result.winner, null)
  assert.equal(back.practice, undefined)
  await play(clients)
  out.finish({ [leader.id]: 2 }, {}, leader.id)
  const bad = await state(clients, 'lobby')
  assert(!bad.result && bad.note.includes('invalid'))
})

test('invalid computer rosters and malformed practice declarations cannot launch a round', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  let info: Partial<Authority>
  const { clients, leader } = await lobby(t, 1, () => ({ ...info, tickRate: 60, tick() {}, input() {} }))
  for (const value of [...invalid.map(computerPlayers => ({ computerPlayers })), { practice: null }, { practice: 1 }]) {
    info = value as Partial<Authority>
    leader.send({ type: 'ready', matchId: await launch(clients) })
    const loading = await leader.state('loading')
    assert(!accepts({ ...loading, practice: true }))
    const back = await leader.state('lobby')
    assert(back.note.includes('invalid') && !back.result)
    assert.equal(back.computerPlayers, undefined)
  }
  assert(warn.mock.calls.length > 0 && warn.mock.calls.length < invalid.length)
  for (const call of warn.mock.calls) assert.match(String(call.arguments[0]), /Invalid computer roster/)
  leader.send({ type: 'select', gameId: 'example', mapId: 'bots' })
  await leader.state('lobby')
  const matchId = await launch(clients)
  info = { computerPlayers: [{ ...bot, team: 'sea' }] }
  leader.send({ type: 'ready', matchId })
  const { match } = await leader.state('loading')
  const playing = await leader.state('playing')
  assert.deepEqual(playing.computerPlayers, info.computerPlayers)
  assert(!accepts({ ...playing, computerPlayers: [bot] }))
  assert(!accepts({ ...playing, scores: { 'bot-other': 1 } }))
  const map = catalog.games[0].maps.find(m => m.id === 'bots')!
  const collision = { ...map, teams: [...map.teams, { id: bot.id, name: 'Third', color: '#555555' }] }
  assert(!validRoundInfo(info, match!, collision))
})
