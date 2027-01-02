import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { Catalog } from '../../sdk/catalog'
import { validName, type Command, type Result } from '../../shared/protocol'
import { Lobby } from '../../web/lobby'
import { addRound, clearRounds, keepHistory, keepsHistory, loadRounds, roundOf } from '../../web/rounds'
import { readNotice } from '../../web/network/validate'
import { statText } from '../../web/rules'
import { fitName, found, loadProfile, saveProfile } from '../../web/profile'
import { catalog, moded, states } from './fixtures'
import { lobby as party, play, state, catalog as roomCatalog } from '../rooms/support'

// Entries are plain properties and methods are not, as in a browser.
const storage = Object.create({
  getItem(this: Record<string, string>, key: string) { return Object.hasOwn(this, key) ? this[key] : null },
  setItem(this: Record<string, string>, key: string, value: string) { this[key] = value },
  removeItem(this: Record<string, string>, key: string) { delete this[key] }
})
Object.assign(globalThis, { localStorage: storage })
beforeEach(() => { for (const key of Object.keys(storage)) delete storage[key] })

test('a waiting organizer sends profile edits once on return and keeps device settings private', t => {
  const { room, selfId } = states['party-organizer']!
  assert.ok(room?.match && !room.seats.includes(selfId))
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code) })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lobby = new Lobby(catalog, () => {})
  t.after(() => lobby['windows'].close())
  const sent: Command[] = []
  t.mock.method(lobby, 'send', (command: Command) => { sent.push(command) })
  lobby['receive']({ type: 'state', selfId, room })
  lobby.rename('Organizer')
  lobby.personalize('arena', 'suit', 'banded')
  lobby.setLocal('arena', { volume: 50 })
  lobby['receive']({ type: 'state', selfId, room })
  assert.deepEqual(sent, [])
  assert.equal(lobby.state.room?.players[0]?.settings.suit, 'plain')
  const returned = { ...room, phase: 'lobby' as const, match: null, startedAt: null, ready: [] }
  lobby['receive']({ type: 'state', selfId, room: returned })
  lobby['receive']({ type: 'state', selfId, room: returned })
  assert.deepEqual(sent, [
    { type: 'rename', name: 'Organizer' },
    { type: 'setting', scope: 'player', id: 'suit', value: 'banded' }
  ])
})

for (const source of ['this device', 'the account']) {
  test(`a choice from ${source} during reconnection reaches the party once when it comes back`, t => {
    const { room, selfId } = states['party-organizer']!
    assert.ok(room)
    const returned = { ...room, phase: 'lobby' as const, match: null, startedAt: null, ready: [] }
    Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code) })
    t.after(() => {
      Reflect.deleteProperty(globalThis, 'window')
      Reflect.deleteProperty(globalThis, 'location')
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const lobby = new Lobby(catalog, () => {})
    t.after(() => lobby['windows'].close())
    const sent: Command[] = []
    t.mock.method(lobby, 'send', (command: Command) => { if (lobby.state.link === 'online') sent.push(command) })
    const resume = () => lobby['receive']({ type: 'state', selfId, room: returned })
    resume()
    sent.length = 0
    lobby['interrupt']()
    if (source === 'this device') lobby.personalize('arena', 'suit', 'banded')
    else lobby['take'](profile => ({ ...profile, games: { arena: { player: { suit: 'banded' } } } }))
    assert.equal(lobby.state.profile.games.arena?.player?.suit, 'banded')
    resume()
    resume()
    assert.deepEqual(sent.filter(command => command.type === 'setting'), [
      { type: 'setting', scope: 'player', id: 'suit', value: 'banded' }
    ])
  })
}

for (const timing of ['before', 'after'] as const) {
  test(timing === 'before' ? 'Watch changes the retry while its socket opens' : 'Watch waits for an answer once a normal join is sent', async t => {
    const { room } = states['party-countdown-out']!
    assert.ok(room)
    const sent: Command[] = []
    let socket!: Socket
    class Socket {
      static OPEN = 1
      readyState = 1
      onopen!: () => void
      onmessage!: (event: { data: string }) => void
      constructor() { socket = this }
      send(text: string) { sent.push(JSON.parse(text)) }
      close() { this.readyState = 3 }
    }
    for (const [name, value] of Object.entries({ window: new EventTarget(), location: new URL('http://localhost/'), WebSocket: Socket })) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name)
      Object.defineProperty(globalThis, name, { value, configurable: true })
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, name, previous)
        else Reflect.deleteProperty(globalThis, name)
      })
    }
    const lobby = new Lobby(catalog, () => {})
    const entry = lobby['entry'] = { text: room.code, name: 'River', edited: false, tries: 1 }
    Object.assign(lobby.state, { link: 'connecting', waiting: true })
    try {
      await lobby['approach'](entry)
      assert.deepEqual(sent, [])
      if (timing === 'before') lobby.watchRound()
      socket.onopen()
      assert.deepEqual(sent, [{ type: 'join', name: 'River', code: room.code, ...timing === 'before' && { spectator: true } }])
      if (timing === 'after') {
        assert.equal(lobby.state.waiting, 'joining')
        lobby.watchRound()
        assert.equal(lobby['entry']?.spectator, undefined)
        assert.equal(sent.length, 1)
        // The retry was refused. The next one can now take a different route.
        socket.onmessage({ data: JSON.stringify({ type: 'error', code: 'in-progress', message: 'A round is in progress.' }) })
        assert.equal(lobby.state.waiting, true)
        lobby.watchRound()
        assert.equal(lobby.state.waiting, 'watching')
        assert.equal(lobby['entry']?.spectator, true)
      }
    } finally {
      lobby.withdraw()
      lobby['windows'].close()
    }
  })
}

test('a late Watch for a game that ended never joins the next game as a player', { timeout: 5000 }, async t => {
  const { leader, clients, host, code, games } = await party(t)
  leader.send({ type: 'queue-add', position: 'end', gameId: 'other', mapId: 'race' })
  await state(clients, 'lobby')
  leader.send({ type: 'auto-next', enabled: true })
  await state(clients, 'lobby')
  await play(clients)
  Object.assign(globalThis, { window: new EventTarget(), location: new URL(`http://${host}/#join=${code}`) })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  const updates = new EventTarget()
  const lobby = new Lobby(roomCatalog, () => updates.dispatchEvent(new Event('update')))
  const waiting = () => lobby.state.waiting
  const changed = () => new Promise<void>(resolve => updates.addEventListener('update', () => resolve(), { once: true }))
  try {
    lobby.rename('River')
    await lobby.join(code)
    while (lobby.state.link === 'connecting' && !waiting()) await changed()
    assert.equal(waiting(), true)
    lobby.watchRound()
    // The host queues a game without a spectator view. Finish before the retry reaches it.
    games[0].output.finish({})
    const next = await state(clients, 'lobby')
    assert.equal(next.gameId, 'other')
    assert.ok(next.advanceAt)
    while (lobby.state.link === 'connecting' && waiting() === 'watching') await changed()
    assert.equal(lobby.state.link, 'offline')
    assert.equal(lobby.state.waiting, false)
    assert.equal(lobby['again'], undefined)
    assert.match(lobby.state.problem, /spectator view/)
    assert.equal(lobby.state.invited, code, 'joining as a player is still a choice')
  } finally {
    lobby.withdraw()
    lobby['windows'].close()
  }
})

test('a first party state after Watch never takes a seat or stops a countdown', t => {
  const { room, selfId } = states['party-countdown-out']!
  assert.ok(room?.advanceAt && !room.seats.includes(selfId))
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code) })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  for (const link of ['connecting', 'reconnecting'] as const) {
    const lobby = new Lobby(catalog, () => {})
    t.after(() => lobby['windows'].close())
    const sent: Command[] = []
    t.mock.method(lobby, 'send', (command: Command) => { sent.push(command) })
    lobby['entry'] = { text: room.code, name: 'River', edited: false, tries: 1 }
    Object.assign(lobby.state, { link, waiting: true })
    lobby.watchRound()
    assert.equal(lobby['entry'].spectator, true)
    // The round finished before the first reply, possibly during a reconnect.
    lobby['receive']({ type: 'state', selfId, room: { ...room, spectators: [selfId] } })
    assert.deepEqual(sent.filter(command => command.type === 'seat'), [], link)
    assert.equal(lobby.state.room?.advanceAt, room.advanceAt)
    assert.deepEqual(lobby.state.room?.spectators, [selfId])
  }
})

test('a late host edit cannot carry over to another copy of the same map', t => {
  const { room, selfId } = states['party-solo']!
  assert.ok(room)
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code) })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lobby = new Lobby(catalog, () => {})
  t.after(() => lobby['windows'].close())
  const sent: Command[] = []
  t.mock.method(lobby, 'send', (command: Command) => { sent.push(command) })
  lobby['receive']({ type: 'state', selfId, room })
  lobby.configure('game', 'bots', 3, room)
  assert.equal(lobby.state.room?.gameSettings.bots, 3)
  const next = { ...room, queue: [{ ...room.queue[0], id: 'other' }, ...room.queue] }
  lobby['receive']({ type: 'state', selfId, room: next })
  assert.deepEqual(lobby.state.room?.gameSettings, room.gameSettings)
  const count = sent.length
  lobby.configure('game', 'bots', 4, room)
  assert.equal(sent.length, count)
  assert.deepEqual(lobby.state.room?.gameSettings, room.gameSettings)
})

/** Lets something happen while a method runs, as another window can. */
async function during(name: 'getItem' | 'setItem' | 'removeItem', act: () => void, run: () => void) {
  const proto = Object.getPrototypeOf(storage), real = proto[name]
  let busy = false
  proto[name] = function (...args: string[]) {
    if (!busy) { busy = true; try { act() } finally { busy = false } }
    return real.apply(this, args)
  }
  try { run() } finally { proto[name] = real }
}

const players = [['a', 'ebb'], ['b', 'flood']].map(([id, team]) => ({ id: id!, name: 'Friend ' + id, team: team!, settings: {} }))
const result = (patch: Partial<Result>): Result => ({
  match: { id: 'match-id', hostId: 'a', players, gameId: 'arena', mapId: 'sluice', gameSettings: {}, mapSettings: {} },
  scores: { a: 7, b: 3 }, teamScores: {}, winner: null, stats: { a: { kills: 7, deaths: 2, accuracy: 34, turns: 4 } }, ...patch
})
const seen = (patch: Partial<Result>, self = 'a') => roundOf(catalog, result(patch), self, 1000)

test('tells the outcome from the player\'s side', () => {
  assert.equal(seen({ winner: 'ebb' })?.outcome, 'won')
  assert.equal(seen({ winner: 'a' })?.outcome, 'won')
  assert.equal(seen({ winner: 'flood' })?.outcome, 'lost')
  assert.equal(seen({ winner: 'bot-1', computerPlayers: [{ id: 'bot-1', name: 'Vesper', team: null }] })?.outcome, 'lost')
  assert.equal(seen({ winner: null })?.outcome, 'draw')
  assert.equal(seen({ winner: null, practice: true })?.outcome, 'practice')
  assert.equal(seen({}, 'someone-else'), null)
})

test('keeps only the agreed fields', () => {
  assert.deepEqual(seen({ winner: 'ebb' }), { at: 1000, game: 'Arena', map: 'Sluice', outcome: 'won', score: 7,
    stats: [{ label: 'Kills', value: 7 }, { label: 'Deaths', value: 2 },
      { label: 'Accuracy', value: 34, format: 'percent' }, { label: 'Winch turns', value: 4 }] })
})

test('counts whole characters, also those that take two places', () => {
  const label = '🎲'.repeat(80), round = { ...seen({})!, game: label, map: label, stats: [{ label, value: 1 }] }
  assert.equal(addRound(round), true)
  assert.deepEqual(loadRounds(), [round])
  for (const patch of [{ game: label + 'a' }, { map: 'a'.repeat(81) }, { stats: [{ label: label + '🎲', value: 1 }] }]) {
    storage['gamelobby.round.1.long'] = JSON.stringify({ ...round, ...patch, at: 1 })
    assert.deepEqual(loadRounds(), [round], 'longer than a manifest allows')
  }

  const dice = '🎲'.repeat(24), half = '🎲'[0]!
  for (const name of [dice, 'a'.repeat(24), 'a' + '🎲'.repeat(23), 'Zoë']) {
    saveProfile(profile => ({ ...profile, name }))
    assert.equal(loadProfile().name, name)
    assert.ok(validName(name))
  }
  const fits = (text: string, cursor?: number) => fitName(text, cursor).join('|')
  assert.equal(fits(dice + '🎲'), dice + '|')
  assert.equal(fits('a' + dice), 'a' + '🎲'.repeat(23) + '|')
  assert.equal(fits('a'.repeat(30)), 'a'.repeat(24) + '|')
  // The new part gives way, not the end of the name.
  assert.equal(fits('ab🎲x' + 'c'.repeat(22), 5), 'ab|' + 'c'.repeat(22))
  assert.equal(fits('ab' + 'c'.repeat(20), 2), 'ab|' + 'c'.repeat(20))
  // An older version could keep half a character. No host takes that.
  assert.equal(fits('Ada' + half), 'Ada|')
  assert.ok(validName(fitName(('a' + dice).slice(0, 24))[0]))
})

test('leaves out what the game did not report, and keeps a zero that it did', () => {
  const kept = (a?: Record<string, number>) => seen({ stats: a ? { a } : {} })!.stats.map(({ label, value }) => [label, value])
  assert.deepEqual(kept({ kills: 0, accuracy: 0, turns: 0 }), [['Kills', 0], ['Accuracy', 0], ['Winch turns', 0]])
  assert.deepEqual(kept({ deaths: 2 }), [['Deaths', 2]])
  assert.deepEqual([kept({}), kept(), seen({ stats: undefined })!.stats], [[], [], []])
  // A round saved before this keeps the zero it was written with. Nothing can tell what it meant.
  const old = { ...seen({})!, stats: [{ label: 'Seconds', value: 0 }] }
  addRound(old)
  assert.deepEqual(loadRounds(), [old])
})

test('a gap in the columns of a large party stays a gap', () => {
  const stat = (id: string) => ({ id, label: id })
  const { teamScoreLabel: _, ...course } = catalog.games[0]!.maps[0]!
  const map = { ...course, teams: [], settings: [], stats: [stat('jumps')] }
  const game = { ...catalog.games[0]!, playerSettings: [], settings: [], stats: [stat('laps'), stat('time')], maps: [map] }
  const large: Catalog = { protocolVersion: 2, revision: 'large', games: [game] }
  const [first, second] = ['1', '2'].map(n => '00000000-0000-4000-8000-00000000000' + n) as [string, string]
  const party = { hostId: first, gameId: game.id, mapId: map.id, gameSettings: [], mapSettings: [],
    players: [first, second].map((id, n) => ({ id, name: 'Racer ' + n, team: null, settings: [] })) }
  const room = { ...party, code: 'ABCDEFGH', phase: 'lobby', match: null, scores: {}, teamScores: {}, ready: [], disconnected: [], startedAt: null, note: '',
    spectators: [], sittingOut: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: crypto.randomUUID(), gameId: game.id, mapId: map.id, addedById: first, addedBy: 'Guest' }],
    seats: [0, 1], ping: [null, null], result: { match: { ...party, id: second }, scores: { [first]: 3, [second]: 2 }, teamScores: {}, winner: first,
      stats: { [first]: [3, 74.2, 0], [second]: [2, null, null] } } }
  const notice = readNotice(large, JSON.stringify({ type: 'columns', selfId: second, room }))
  assert.ok(notice?.type === 'state')
  const kept = (id: string) => roundOf(large, notice.room.result!, id, 1)!.stats
  assert.deepEqual(kept(second), [{ label: 'laps', value: 2 }])
  assert.deepEqual(kept(first), [{ label: 'laps', value: 3 }, { label: 'time', value: 74.2 }, { label: 'jumps', value: 0 }])
})

test('keeps a percentage, and rounds from before there were any', () => {
  const old = JSON.stringify({ at: 1, game: 'Arena', map: 'Sluice', outcome: 'won', score: 7, stats: [{ label: 'Accuracy %', value: 34 }] })
  storage['gamelobby.round.1.old'] = old
  storage['gamelobby.round.2.odd'] = JSON.stringify({ ...JSON.parse(old), at: 2, stats: [{ label: 'Lap', value: 3, format: 'time' }] })
  addRound(seen({})!)
  assert.deepEqual(loadRounds(), [seen({}), JSON.parse(old)])
  assert.equal(storage['gamelobby.round.1.old'], old)
  assert.deepEqual([statText(34, 'percent'), statText(34), statText(0, 'percent')], ['34%', '34', '0%'])
})

test('remembers the mode, and keeps rounds from before there were any', () => {
  const party = result({ winner: 'ebb' })
  const named = roundOf(moded, party, 'a', 1000)!
  assert.equal(named.mode, 'Flood control')
  const chosen = roundOf(moded, { ...party, match: { ...party.match, modeId: 'team-deathmatch' } }, 'a', 1001)!
  assert.equal(chosen.mode, 'Team deathmatch')
  assert.deepEqual(chosen.stats.map(({ label }) => label), ['Kills', 'Deaths', 'Accuracy'], 'no columns of the other mode')
  const plain = { ...seen({})!, at: 999 }
  assert.equal('mode' in plain, false)
  for (const round of [plain, named, chosen]) addRound(round)
  assert.deepEqual(loadRounds(), [chosen, named, plain])
  storage['gamelobby.round.9.odd'] = JSON.stringify({ ...chosen, at: 9, mode: 'a'.repeat(81) })
  assert.equal(loadRounds().length, 3)
})

test('holds fifty rounds, newest first, and clears', () => {
  for (let n = 0; n < 60; n++) addRound({ ...seen({})!, at: n })
  assert.deepEqual([loadRounds().length, loadRounds()[0]!.at, loadRounds().at(-1)!.at], [50, 59, 10])
  assert.equal(Object.keys(storage).length, 50)
  assert.equal(clearRounds(), true)
  assert.deepEqual(Object.keys(storage), [])
})

test('windows cannot undo each other', async () => {
  const good = seen({})!
  addRound(good)
  await during('setItem', clearRounds, () => addRound({ ...good, at: 2000 }))
  assert.deepEqual(loadRounds().map(round => round.at), [2000], 'cleared rounds stay cleared')
  await during('setItem', () => addRound({ ...good, at: 3000 }), () => addRound({ ...good, at: 4000 }))
  assert.deepEqual(loadRounds().map(round => round.at), [4000, 3000, 2000])
  // Another window finishes while this one looks for surplus rounds, also when there are already fifty.
  for (let n = 0; n < 50; n++) addRound({ ...good, at: 5000 + n })
  let added = false
  await during('getItem', () => {
    if (!added) added = addRound({ ...good, at: 9001 })
  }, () => addRound({ ...good, at: 9000 }))
  assert.deepEqual(loadRounds().slice(0, 3).map(round => round.at), [9001, 9000, 5049])
  assert.equal(loadRounds().length, 50)
  added = false
  await during('getItem', () => {
    if (!added) added = clearRounds() && addRound({ ...good, at: 9003 })
  }, () => addRound({ ...good, at: 9002 }))
  assert.deepEqual(loadRounds().map(round => round.at), [9003])
  await during('setItem', () => keepHistory(false), () => saveProfile(profile => ({ ...profile, theme: 'dark' })))
  assert.equal(keepsHistory(), false, 'another choice does not switch the history on')
  keepHistory(true)
  assert.equal(keepsHistory(), true)
})

test('ignores and removes what it would not write itself', () => {
  const good = seen({})!
  const long = 'x'.repeat(81)
  const bad: unknown[] = [null, 5, {}, { ...good, at: 1e300 }, { ...good, outcome: 'cheated' }, { ...good, stats: [null] }, { ...good, map: {} },
    { ...good, name: 'River' }, { ...good, stats: [{ ...good.stats[0], url: 'http://host/#join=X' }] }, { ...good, map: long },
    { ...good, stats: [{ label: long, value: 1 }] }, { ...good, stats: Array(33).fill(good.stats[0]) }]
  for (const [n, round] of bad.entries()) storage.setItem('gamelobby.round.' + n, JSON.stringify(round))
  storage.setItem('gamelobby.round.text', '{')
  assert.deepEqual(loadRounds(), [])
  assert.equal(addRound(good), true)
  assert.deepEqual(loadRounds(), [good])
  assert.equal(Object.keys(storage).length, 1)
})

test('says when storage refuses', async () => {
  const good = seen({})!
  addRound(good)
  const refuse = () => { throw new Error('Quota') }
  await during('setItem', refuse, () => {
    assert.equal(addRound({ ...good, at: 2000 }), false)
    assert.equal(keepHistory(false), false)
    assert.equal(saveProfile(profile => ({ ...profile, theme: 'dark' })), false)
  })
  await during('removeItem', refuse, () => assert.equal(clearRounds(), false))
  assert.deepEqual(loadRounds(), [good], 'what could not be cleared is still there')
  assert.equal(keepsHistory(), true)
})

test('changes only its own part of a profile another window wrote', () => {
  storage.setItem('gamelobby.profile', JSON.stringify({ name: 'Morgan', fullscreen: false }))
  assert.equal(saveProfile(profile => ({ ...profile, theme: 'dark' })), true)
  assert.deepEqual([loadProfile().name, loadProfile().fullscreen, loadProfile().theme], ['Morgan', false, 'dark'])
})

test('a change leaves what only a newer version knows', () => {
  storage.setItem('gamelobby.profile', JSON.stringify({ name: 'Morgan', theme: 'sepia', games: { tag: { local: { jump: 'KeyT' } } }, layout: { wide: true } }))
  assert.equal(saveProfile(profile => ({ ...profile, games: { ...profile.games, '@shooter': { local: { jump: 'KeyJ' } } } })), true)
  assert.deepEqual(JSON.parse(storage.getItem('gamelobby.profile')), { name: 'Morgan', theme: 'sepia', games: { tag: { local: { jump: 'KeyT' } }, '@shooter': { local: { jump: 'KeyJ' } } }, layout: { wide: true } })
})

test('tells nothing stored from something nobody can read', async () => {
  assert.equal(found(), 'nothing')
  for (const text of ['{"name":"No', 'null', '[]', '7']) {
    storage.setItem('gamelobby.profile', text)
    assert.deepEqual([found(), loadProfile().name], ['damaged', ''])
  }
  storage.setItem('gamelobby.profile', '{}')
  assert.equal(found(), 'profile')
  await during('getItem', () => { throw new Error('Blocked') }, () => assert.deepEqual([found(), loadProfile().theme], ['nothing', 'system']))
})

test('the seconds until the next round are known only to who was there when they started', t => {
  const { room, selfId } = states['party-countdown']!
  assert.ok(room?.advanceAt)
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code) })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  const { advanceAt, ...before } = room
  const open = () => {
    const lobby = new Lobby(catalog, () => {})
    t.after(() => lobby['windows'].close())
    t.mock.method(lobby, 'send', () => {})
    return lobby
  }
  const late = open(), early = open(), returning = open()
  late['receive']({ type: 'state', selfId, room })
  assert.equal(late.state.due, null)
  early['receive']({ type: 'state', selfId, room: before })
  early['receive']({ type: 'state', selfId, room })
  const { due } = early.state
  assert.ok(due && due > performance.now())
  early['receive']({ type: 'state', selfId, room: { ...room, autoNext: true } })
  assert.equal(early.state.due, due)
  early['receive']({ type: 'state', selfId, room: before })
  assert.equal(early.state.due, null)
  returning['receive']({ type: 'state', selfId, room: before })
  returning['set']({ link: 'reconnecting' })
  returning['receive']({ type: 'state', selfId, room })
  assert.equal(returning.state.due, null)
})

test('the reason for a stopped countdown follows only who saw the seconds outside the party page', t => {
  const { room, selfId } = states['party-countdown']!
  assert.ok(room?.advanceAt && room.result)
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/#join=' + room.code), history: { replaceState() {} } })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
    Reflect.deleteProperty(globalThis, 'history')
  })
  const { advanceAt, ...resting } = room
  const stopped = { ...resting, note: 'Stopped.' }, { result } = room
  const open = (page: 'games' | 'party', first = room) => {
    const lobby = new Lobby(catalog, () => {})
    t.after(() => lobby['windows'].close())
    t.mock.method(lobby, 'send', () => {})
    lobby['receive']({ type: 'state', selfId, room: first })
    lobby.show(page)
    return { lobby, get: (room: typeof stopped) => { lobby['receive']({ type: 'state', selfId, room }); return !!lobby.state.counted } }
  }
  const seen = open('games')
  assert.equal(seen.get(stopped), true)
  seen.lobby.show('settings')
  assert.equal(seen.get(stopped), true)
  seen.lobby.show('party')
  seen.lobby.show('games')
  assert.equal(seen.get(stopped), false, 'the party page told it')
  // A launch, another result and another party.
  assert.equal(open('games').get({ ...stopped, result: null }), false)
  assert.equal(open('games').get({ ...stopped, result: { ...result, match: { ...result.match, id: 'later' } } }), false)
  const left = open('games')
  left.lobby.leave()
  assert.equal(left.get(stopped), false)

  // The seconds were on the party page, were over before, or ran while nothing came through.
  assert.equal(open('party').get(stopped), false)
  assert.equal(open('games', stopped).get(stopped), false)
  const lost = open('party')
  lost.lobby['set']({ link: 'reconnecting' })
  lost.lobby.show('games')
  assert.equal(lost.get(stopped), false)
  const back = open('games')
  back.lobby['set']({ link: 'reconnecting' })
  assert.equal(back.get(stopped), true)
})
