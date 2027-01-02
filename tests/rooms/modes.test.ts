import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drawTeams } from '../../server/room/teams.ts'
import { launchBlocker, type Control, type Player } from '../../shared/protocol.ts'
import { catalog, lobby, play, state, type Client } from './support.ts'

const sides = catalog.games[0].maps.find(m => m.id === 'sides')!
const pairs = { type: 'mode', modeId: 'pairs' } as const
const defaults = { type: 'mode', modeId: null } as const

async function change(clients: Client[], command: Control, sender = clients[0]) {
  sender.send(command)
  return state(clients, 'lobby')
}

test('only the host can prefer a mode, and a fallback keeps the current map settings', async t => {
  const { leader, clients } = await lobby(t)
  const guest = clients[1]
  await guest.rejected(pairs)
  await guest.rejected({ type: 'teams', policy: 'shuffle' })
  for (const bad of [{ type: 'mode' }, { type: 'mode', modeId: 7 }, { type: 'mode', modeId: 'unknown' },
    { type: 'teams', policy: null }, { type: 'teams', policy: 'auto' }, { type: 'launch', expected: false }]) {
    await leader.rejected(JSON.stringify(bad))
  }
  await change(clients, { type: 'setting', scope: 'player', id: 'kit', value: 'swift' }, guest)
  await change(clients, { type: 'setting', scope: 'game', id: 'minutes', value: 4 })
  await change(clients, { type: 'select', gameId: 'example', mapId: 'sides' })
  const before = await change(clients, { type: 'setting', scope: 'map', id: 'mist', value: false })
  assert.deepEqual(await change(clients, pairs), { ...before, modePreference: 'pairs' })
  assert.deepEqual(await change(clients, defaults), before)
  await change(clients, pairs)
  const selected = await change(clients, { type: 'select', gameId: 'example', mapId: 'solo' })
  assert.equal(selected.modeId, 'pairs')
  assert.equal(selected.modePreference, 'pairs')
  assert.deepEqual(selected.mapSettings, { laps: 2 })
  assert.deepEqual(selected.gameSettings, { minutes: 4 })
  assert.deepEqual(selected.players[1].settings, { kit: 'swift' })
  await leader.rejected({ type: 'setting', scope: 'map', id: 'mist', value: false })
  await change(clients, { type: 'setting', scope: 'map', id: 'laps', value: 4 })
  leader.send(pairs)
  leader.send({ type: 'select', gameId: 'example', mapId: 'solo' })
  assert.deepEqual(await leader.drain(), [])
  const current = await change(clients, { type: 'teams', policy: 'keep' })
  assert.deepEqual(current.mapSettings, { laps: 4 })
  const classic = await change(clients, defaults)
  assert.deepEqual(classic.mapSettings, { mist: true })
  assert.equal(classic.modeId, undefined)
  assert.equal(classic.modePreference, undefined)
  assert.deepEqual(classic.players.map(p => p.team), [null, null])
})

test('loading, authority, live team scores and the old result use the same frozen rules', async t => {
  const { leader, clients, games } = await lobby(t)
  await change(clients, pairs)
  await change(clients, { type: 'setting', scope: 'map', id: 'laps', value: 5 })
  leader.send({ type: 'launch' })
  const { match } = await state(clients, 'loading')
  assert(match)
  assert.equal(match.modeId, 'pairs')
  assert.deepEqual(match.mapSettings, { laps: 5 })
  assert.deepEqual(match.players.map(p => p.team), ['sun', 'sea'])
  assert(!('modePreference' in match) && !('teamPolicy' in match))
  assert.equal(await leader.rejected(defaults), 'in-progress')
  assert.equal(await leader.rejected({ type: 'teams', policy: 'shuffle' }), 'in-progress')
  await play(clients, match.id)
  assert.deepEqual(games[0].match, match)
  assert.equal(await leader.rejected(defaults), 'in-progress')
  assert.equal(await leader.rejected({ type: 'teams', policy: 'keep' }), 'in-progress')
  const scores = { [leader.id]: 1 }, teamScores = { sun: 3, sea: 1 }
  games[0].output.update(scores, teamScores)
  assert.deepEqual((await state(clients, 'playing')).teamScores, teamScores)
  const stats = { [leader.id]: { jumps: 2, passes: 3 } }
  games[0].output.finish(scores, teamScores, 'sun', stats)
  const { result } = await state(clients, 'lobby')
  assert.deepEqual(result, { match, scores, teamScores, winner: 'sun', stats })
  const classic = await change(clients, defaults)
  assert.deepEqual(classic.result, result)
  assert.deepEqual(classic.mapSettings, { mist: true })
  await play(clients)
  assert(!('modeId' in games[1].match))
  t.mock.method(console, 'warn', () => {})
  games[1].output.finish(scores, {}, leader.id, stats)
  const invalid = await state(clients, 'lobby')
  assert(!invalid.result && invalid.note.includes('invalid'))
})

test('keep follows the seat through solo play, host transfer, a new game and reconnection', async t => {
  const { clients, connect, code } = await lobby(t, 4)
  const [host, heir, away, last] = clients
  await change(clients, pairs)
  await change(clients, { type: 'team', team: 'sun' }, heir)
  await change(clients, { type: 'team', team: 'sea' }, away)
  await change(clients, { type: 'teams', policy: 'keep' })
  const solo = await change(clients, { type: 'mode', modeId: 'dash' })
  assert(solo.players.every(p => p.team === null))
  await play(clients)
  away.socket.terminate()
  await state([host, heir, last], 'playing')
  host.send({ type: 'leave' })
  const promoted = await state([heir, last], 'playing')
  assert.equal(promoted.hostId, heir.id)
  assert.equal(promoted.match?.hostId, host.id)
  assert.equal(promoted.teamPolicy, 'keep')
  await change([heir, last], { type: 'return' })
  const fallback = await change([heir, last], { type: 'select', gameId: 'other', mapId: 'race' })
  assert.equal(fallback.modePreference, 'dash')
  assert.equal(fallback.modeId, undefined)
  const newcomer = await connect()
  newcomer.send({ type: 'join', name: 'New', code })
  const present = [heir, last, newcomer]
  await state(present, 'lobby')
  const retained = await change(present, pairs)
  assert.deepEqual(retained.players.map(p => p.team), ['clay', 'ice', 'ice', 'clay'])
  const back = await connect()
  back.send({ type: 'resume', token: away.token })
  const all = [heir, back, last, newcomer]
  const restored = await state(all, 'lobby')
  assert.equal(back.id, away.id)
  assert.deepEqual(restored.players, retained.players)
  await play(all)
  const returned = await change(all, { type: 'return' })
  assert.deepEqual(returned.players, retained.players)
  await change(all, { type: 'teams', policy: 'default' })
  const reset = await change(all, { type: 'select', gameId: 'example', mapId: 'sides' })
  assert.deepEqual(reset.players.map(p => p.team), ['sun', 'sea', 'sun', 'sea'])
  assert.equal(reset.teamPolicy, undefined)
})

test('keep moves each missing side together and restores all four original groups', async t => {
  const { clients } = await lobby(t, 8)
  const four = { type: 'select', gameId: 'example', mapId: 'four' } as const
  await change(clients, four)
  // Put the displaced players next to their teammate in join order, so a round-robin deal would split them.
  await change(clients, { type: 'team', team: 'leaf' }, clients[3])
  const original = await change(clients, { type: 'team', team: 'ink' }, clients[6])
  assert.deepEqual(original.players.map(p => p.team), ['sun', 'sea', 'leaf', 'leaf', 'sun', 'sea', 'ink', 'ink'])
  await change(clients, { type: 'teams', policy: 'keep' })
  const two = await change(clients, { type: 'select', gameId: 'example', mapId: 'sides' })
  assert.deepEqual(two.players.map(p => p.team), ['sun', 'sea', 'sun', 'sun', 'sun', 'sea', 'sea', 'sea'])
  assert.deepEqual((await change(clients, four)).players, original.players)
})

test('keep respects a manual switch after merging sides, across another game and solo play', async t => {
  const { clients } = await lobby(t, 4)
  const four = { type: 'select', gameId: 'example', mapId: 'four' } as const
  await change(clients, four)
  await change(clients, { type: 'teams', policy: 'keep' })
  const two = await change(clients, { type: 'select', gameId: 'example', mapId: 'sides' })
  assert.deepEqual(two.players.map(p => p.team), ['sun', 'sea', 'sun', 'sea'])
  const moved = await change(clients, { type: 'team', team: 'sun' }, clients[1])
  assert.deepEqual(moved.players.map(p => p.team), ['sun', 'sun', 'sun', 'sea'])
  // The new game has two differently named teams. Do not move the third player to even the numbers.
  await change(clients, pairs)
  const next = await change(clients, { type: 'select', gameId: 'other', mapId: 'race' })
  assert.deepEqual(next.players.map(p => p.team), ['clay', 'clay', 'clay', 'ice'])
  assert((await change(clients, defaults)).players.every(p => p.team === null))
  assert.deepEqual((await change(clients, pairs)).players, next.players)
  const restored = await change(clients, four)
  assert.deepEqual(restored.players.map(p => p.team), ['sun', 'sun', 'leaf', 'ink'])
})

test('reclaiming a place on the only co-op side keeps a saved team', async t => {
  const { clients } = await lobby(t)
  const sides = { type: 'select', gameId: 'example', mapId: 'sides' } as const
  const original = await change(clients, sides)
  assert.equal(original.players[1].team, 'sea')
  await change(clients, { type: 'teams', policy: 'keep' })
  await change(clients, { type: 'seat', seated: false }, clients[1])
  await change(clients, { type: 'select', gameId: 'example', mapId: 'coop' })
  const together = await change(clients, { type: 'seat', seated: true, team: 'sun' }, clients[1])
  assert.equal(together.players[1].team, 'sun')
  assert.deepEqual((await change(clients, sides)).players, original.players)
})

test('a co-op launch under shuffle preserves saved groups and seats a newcomer after them', async t => {
  const { clients, connect, code } = await lobby(t, 7)
  const four = { type: 'select', gameId: 'example', mapId: 'four' } as const
  const original = await change(clients, four)
  await change(clients, { type: 'teams', policy: 'shuffle' })
  await change(clients, { type: 'select', gameId: 'example', mapId: 'coop' })
  const newcomer = await connect()
  newcomer.send({ type: 'join', name: 'New', code })
  clients.push(newcomer)
  assert((await state(clients, 'lobby')).players.every(p => p.team === 'sun'))
  await play(clients)
  await change(clients, { type: 'return' })
  await change(clients, { type: 'teams', policy: 'keep' })
  const two = await change(clients, { type: 'select', gameId: 'example', mapId: 'sides' })
  // The two Leaf players join Sun and the one Ink player joins Sea. The last seat evens the sides.
  assert.deepEqual(two.players.map(p => p.team), ['sun', 'sea', 'sun', 'sea', 'sun', 'sea', 'sun', 'sea'])
  const restored = await change(clients, four)
  assert.deepEqual(restored.players.slice(0, 7), original.players)
  assert.equal(restored.players[7].team, 'sea')
})

// Give each group the index of its first member, independent of side names.
function groups(players: Player[]) {
  return players.map(p => players.findIndex(q => p.team === q.team))
}

test('a repeated deal or just a swap of colors still mixes teammates when possible', () => {
  for (const count of [1, 2, 3, 4, 5, 8]) for (const swapNames of [false, true]) {
    const players = Array.from({ length: count }, (_, i) =>
      ({ id: String(i), name: 'Guest ' + i, team: sides.teams[i % 2].id, settings: {} }))
    const order = players.slice()
    const before = groups(players)
    let picks = 0
    // Keep every seat in place. The final pick optionally swaps the two team names.
    drawTeams(players, sides.teams, limit => ++picks === count && swapNames ? 0 : limit - 1)
    assert.equal(picks, count)
    assert.deepEqual(players, order)
    if (count > 2) assert.notDeepEqual(groups(players), before)
    else assert.equal(players[0].team, 'sea')
    const sun = players.filter(p => p.team === 'sun').length
    assert(Math.abs(sun - (count - sun)) <= 1)
  }
})

test('shuffle waits for a valid launch and draws fresh, balanced groups on a rematch', async t => {
  const { clients, leader, connect, games } = await lobby(t, 5)
  await change(clients, { type: 'select', gameId: 'example', mapId: 'sides' })
  for (const i of [1, 3]) await change(clients, { type: 'team', team: 'sun' }, clients[i])
  await leader.rejected({ type: 'launch' })
  const pending = await change(clients, { type: 'teams', policy: 'shuffle' })
  assert.equal(launchBlocker(pending, sides), '')
  assert(pending.players.every(p => p.team === 'sun'))
  await clients[1].rejected({ type: 'team', team: 'sea' })
  const away = clients.pop()!
  away.socket.terminate()
  await state(clients, 'lobby')
  await leader.rejected({ type: 'launch' })
  const back = await connect()
  back.send({ type: 'resume', token: away.token })
  clients.push(back)
  assert.deepEqual((await state(clients, 'lobby')).players, pending.players)
  let previous = pending.players
  for (let round = 0; round < 3; round++) {
    leader.send({ type: 'launch' })
    const { players, match } = await state(clients, 'loading')
    assert(match)
    assert.deepEqual(players.map(p => p.id), pending.players.map(p => p.id))
    assert.deepEqual(players, match.players)
    assert.notDeepEqual(groups(players), groups(previous))
    assert([2, 3].includes(players.filter(p => p.team === 'sun').length))
    await play(clients, match.id)
    assert.deepEqual(games[round].match.players, players)
    games[round].output.finish({}, { sun: 2 }, 'sun')
    const returned = await state(clients, 'lobby')
    assert.deepEqual(returned.result?.match.players, players)
    assert.equal(returned.teamPolicy, 'shuffle')
    previous = players
  }
})
