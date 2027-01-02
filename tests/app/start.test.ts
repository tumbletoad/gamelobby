import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { Catalog, Setting } from '../../sdk/index'
import type { Client } from '../../web/account'
import { here, itemsOf } from '../../web/synced'
import { themeOf, type Profile } from '../../web/profile'
import { catalog } from './fixtures'

let full = false, blocked = false
/** The longest entry that still fits. */
let largest = Infinity
let refused = ''
// Entries are plain properties and methods are not, as in a browser.
const storage: Record<string, string> = Object.create({
  getItem(this: Record<string, string>, key: string) { if (blocked) throw new Error('Blocked'); return Object.hasOwn(this, key) ? this[key] : null },
  setItem(this: Record<string, string>, key: string, text: string) { if (full || text.length > largest || key === refused) throw new Error('Full'); this[key] = text },
  removeItem(this: Record<string, string>, key: string) { delete this[key] }
})
const clear = () => { for (const key of Object.keys(storage)) delete storage[key] }
/** What the window that opened last does when another one stores something. */
let hear = (_: object) => {}
Object.assign(globalThis, {
  localStorage: storage, window: { addEventListener(type: string, listener: (event: object) => void) { if (type === 'storage') hear = listener } }, location: { hash: '', host: 'here', origin: 'http://here', pathname: '/' },
  // A real one would keep this process waiting.
  BroadcastChannel: class { postMessage() {} }
})
const { Lobby } = await import('../../web/lobby')

const number = { kind: 'number', min: 0.1, step: 0.01 } as const
const arena: Catalog = { ...catalog, games: [{ ...catalog.games[0]!, id: 'arena', name: 'Arena', localSettings: [
  { ...number, id: 'sensitivity', label: 'Mouse', default: 1.25, max: 10, shared: 'sensitivity' }, { ...number, id: 'zoomSensitivity', label: 'Zoom', default: 1, max: 3, shared: 'zoomSensitivity' }] as Setting[] }] }
/** What a player finds when the page opens, and what is stored then. */
function start(stored?: string) {
  clear()
  if (stored !== undefined) storage['gamelobby.profile'] = stored
  return again()
}
function again() {
  const lobby = new Lobby(arena, () => {}), { sensitivity, zoomSensitivity } = lobby.localSettings('arena')
  return { lobby, aim: [sensitivity, zoomSensitivity], unsaved: lobby.state.unsaved, text: storage['gamelobby.profile'] }
}

// A test that fails halfway leaves the next one a storage that works.
afterEach(() => { full = blocked = false; largest = Infinity; refused = '' })

test('whoever has a profile keeps their aim, and only someone without one is new', () => {
  for (const stored of ['{"name":"Noor"}', '{"theme":"dark","games":{}}', '{"games":{"arena":{"local":{"volume":50}}}}']) {
    assert.deepEqual(start(stored).aim, [2, 0.85], stored)
    assert.deepEqual(again().aim, [2, 0.85])
  }
  assert.deepEqual(start().aim, [1.25, 1])
  again().lobby.remember({ name: 'Noor' })
  assert.deepEqual(again().aim, [1.25, 1], 'a new player stays one')
  clear()
  storage['gamelobby.round.1.a'] = JSON.stringify({ at: 1, game: 'Arena', map: 'Sluice', outcome: 'won', score: 1, stats: [] })
  assert.deepEqual(again().aim, [2, 0.85], 'a round without a profile tells it too')
})

test('a profile nobody can read is left alone until the player changes something', () => {
  for (const games of ['[]', '"x"', 'null', '{"arena":"x"}', '{"arena":{"local":[]}}']) {
    const text = `{"name":"Noor","games":${games}}`, odd = start(text)
    assert.deepEqual([odd.aim, odd.text, odd.unsaved, odd.lobby.state.profile.name], [[2, 0.85], text, false, 'Noor'], games)
  }
  // One part of an entry says nothing about the other.
  const half = start('{"games":{"arena":{"player":null,"local":{"sensitivity":3}},"tag":{"player":{"color":"red"},"local":7}}}')
  assert.equal(half.aim[0], 3)
  half.lobby.remember({ name: 'Noor' })
  const { arena: kept, tag } = JSON.parse(storage['gamelobby.profile']!).games
  assert.deepEqual([kept.local, tag], [{ sensitivity: 3 }, { player: { color: 'red' } }])
  const broken = start('{"name":"No')
  assert.deepEqual([broken.aim, broken.text, broken.unsaved], [[2, 0.85], '{"name":"No', false])
  broken.lobby.setLocal('arena', { sensitivity: 3 })
  assert.deepEqual(again().aim, [3, 0.85])
})

test('a change that could not be stored outlives what another window stores', () => {
  const { lobby } = start('{"name":"Noor"}'), here = hear
  full = true
  lobby.setLocal('arena', { sensitivity: 3 })
  lobby.remember({ theme: 'dark' })
  full = false
  assert.equal(lobby.state.unsaved, true)
  const other = JSON.parse(storage['gamelobby.profile']!)
  storage['gamelobby.profile'] = JSON.stringify({ ...other, name: 'Ada', games: { ...other.games, arena: { ...other.games.arena, local: { zoomSensitivity: 2 } } } })
  here({ key: 'gamelobby.profile' })
  const shown = () => [lobby.localSettings('arena').sensitivity, lobby.localSettings('arena').zoomSensitivity, lobby.state.profile.theme]
  assert.deepEqual(shown(), [3, 2, 'dark'])
  // The next change that is stored takes them along, so nothing is lost after that.
  lobby.setLocal('arena', { volume: 50 })
  assert.equal(lobby.state.unsaved, false, 'the warning goes with the reason')
  assert.deepEqual([again().aim, again().lobby.state.profile.theme, again().lobby.state.profile.name], [[3, 2], 'dark', 'Ada'])
  storage['gamelobby.profile'] = JSON.stringify({ name: 'Ada', games: { arena: { aim: 'old', local: { sensitivity: 4 } } } })
  here({ key: 'gamelobby.profile' })
  assert.equal(lobby.localSettings('arena').sensitivity, 4, 'from then on the other window counts again')
})

test('a saved change does not take back the warning about a round that was lost', () => {
  const { lobby } = start('{"name":"Noor"}')
  ;(lobby as unknown as { saved(kept: boolean, round: boolean): void }).saved(false, true)
  lobby.setLocal('arena', { sensitivity: 3 })
  assert.equal(lobby.state.unsaved, true)
  lobby.dismissUnsaved()
  assert.equal(lobby.state.unsaved, false)
})

test('the start keeps what a newer version wrote, and loses nothing when it cannot store who somebody was', () => {
  const { text } = start('{"name":"Noor","layout":{"wide":true}}')
  assert.deepEqual([JSON.parse(text!).name, JSON.parse(text!).layout], ['Noor', { wide: true }])
  full = true
  const refused = start('{"name":"Noor"}'), fresh = start()
  full = false
  assert.deepEqual([refused.aim, refused.unsaved, fresh.aim, fresh.unsaved], [[2, 0.85], false, [1.25, 1], false])
  assert.deepEqual([start(refused.text).aim, start(fresh.text).aim], [[2, 0.85], [1.25, 1]])
})

test('a choice that could not be stored gives way to what another window stored after it', () => {
  const { lobby: a } = start('{"name":"Noor","theme":"light","games":{"arena":{"local":{"sensitivity":1}}}}'), heard = hear, b = again().lobby
  full = true
  a.remember({ theme: 'dark' })
  a.setLocal('arena', { sensitivity: 3 })
  a.favor('arena', true)
  full = false
  b.remember({ theme: 'system' })
  b.favor('other', true)
  // Before the browser tells this window, a change here does not bring the old choice back either.
  a.remember({ name: 'Ada' })
  const stored = () => JSON.parse(storage['gamelobby.profile']!)
  assert.deepEqual([stored().theme, stored().name, stored().games.arena.local.sensitivity, stored().favorites], ['system', 'Ada', 3, ['arena', 'other']])
  heard({ key: 'gamelobby.profile' })
  assert.equal(a.state.profile.theme, 'system')
  full = true
  a.remember({ theme: 'dark' })
  full = false
  b.remember({ theme: 'light' })
  a.remember({ theme: 'dark' })
  assert.equal(stored().theme, 'dark', 'a press after it counts')
})

test('blocked storage changes nothing that shows, and a choice made meanwhile gives way to a newer one', () => {
  const { lobby } = start('{"name":"Noor","theme":"light"}'), heard = hear
  blocked = full = true
  heard({ key: 'gamelobby.profile' })
  assert.deepEqual([lobby.state.profile.theme, lobby.state.profile.name], ['light', 'Noor'])
  lobby.remember({ theme: 'dark' })
  lobby.remember({ name: 'Ada' })
  blocked = full = false
  storage['gamelobby.profile'] = '{"name":"Noor","theme":"system"}'
  lobby.setLocal('arena', { sensitivity: 3 })
  const { name, theme } = JSON.parse(storage['gamelobby.profile'])
  assert.deepEqual([name, theme], ['Ada', 'system'])
  // A window that never could look knows of nothing older, so the choice of its player counts.
  blocked = full = true
  const first = again().lobby
  first.remember({ theme: 'dark' })
  blocked = full = false
  first.remember({ name: 'Mila' })
  assert.equal(JSON.parse(storage['gamelobby.profile']).theme, 'dark')
})

test('a choice that gave way once never comes back', () => {
  const { lobby: a } = start('{"name":"Noor","games":{"arena":{"player":{"color":"mint"},"local":{"sensitivity":2}}}}'), heard = hear, b = again().lobby
  full = true
  a.personalize('arena', 'color', 'sky')
  a.setLocal('arena', { sensitivity: 3 })
  a.setLocal('arena', { sensitivity: null })
  a.favor('arena', true)
  full = false
  const both = (color: string, sensitivity: number, on: boolean) => {
    b.personalize('arena', 'color', color)
    b.setLocal('arena', { sensitivity })
    b.favor('arena', on)
    heard({ key: 'gamelobby.profile' })
  }
  both('amber', 4, true)
  both('mint', 2, false)
  a.remember({ name: 'Ada' })
  const { name, favorites, games: { arena } } = JSON.parse(storage['gamelobby.profile']!)
  assert.deepEqual([name, favorites, arena.player, arena.local], ['Ada', [], { color: 'mint' }, { sensitivity: 2 }])
})

test('a theme that only a newer version knows stays until the player picks another one', () => {
  // Also what nobody would call a theme. None of it is a choice for the one of the system.
  for (const odd of ['sepia', '', false, 0, null, { base: 'dark' }]) {
    const { lobby: a } = start('{"name":"Noor"}'), heard = hear, text = JSON.stringify(odd), theme = () => JSON.stringify(JSON.parse(storage['gamelobby.profile']!).theme)
    const offered = () => here(itemsOf([]), [], a.state.profile).theme
    full = true
    a.remember({ theme: 'dark' })
    full = false
    storage['gamelobby.profile'] = JSON.stringify({ name: 'Noor', theme: odd })
    heard({ key: 'gamelobby.profile' })
    a.remember({ name: 'Ada' })
    assert.deepEqual([theme(), themeOf(a.state.profile), offered()], [text, 'system', null], text)
    for (const picked of ['dark', 'system'] as const) {
      a.remember({ theme: picked })
      assert.deepEqual([theme(), themeOf(a.state.profile), offered()], [JSON.stringify(picked), picked, picked], 'a press counts, and the account can hear about it')
    }
    assert.ok(!storage['gamelobby.profile']!.includes('newer'))
  }
})

test('what another window stored while this one could not look shows after the next look', () => {
  const { lobby: a } = start('{"name":"Noor","theme":"light"}'), heard = hear
  blocked = full = true
  storage['gamelobby.profile'] = '{"name":"Noor","theme":"dark"}'
  heard({ key: 'gamelobby.profile' })
  assert.equal(a.state.profile.theme, 'light')
  blocked = full = false
  a.remember({ name: 'Ada' })
  assert.deepEqual([a.state.profile.theme, a.state.profile.name, a.state.unsaved], ['dark', 'Ada', false])
})

test('a window that could not look at the start still finds out who was here before', () => {
  for (const [stored, aim] of [['{"name":"Noor","theme":"dark"}', [2, 0.85]], [undefined, [1.25, 1]]] as const) {
    clear()
    if (stored) storage['gamelobby.profile'] = stored
    blocked = full = true
    const { lobby } = again()
    blocked = full = false
    lobby.favor('arena', true)
    const { sensitivity, zoomSensitivity } = lobby.localSettings('arena')
    assert.deepEqual([[sensitivity, zoomSensitivity], themeOf(lobby.state.profile), again().aim], [aim, stored ? 'dark' : 'system', aim], stored)
  }
})

test('the first round of a new player does not make them an old one', () => {
  clear()
  blocked = full = true
  const { lobby } = again(), map = arena.games[0]!.maps[0]!
  lobby.remember({ name: 'Noor' })
  blocked = full = false
  const room = lobby as unknown as { played: string; record(room: object): void }
  room.played = 'one'
  room.record({ result: { match: { id: 'one', gameId: 'arena', mapId: map.id, players: [{ id: lobby.state.selfId }] }, winner: null, scores: {}, teamScores: {} } })
  assert.deepEqual(lobby.state.rounds.map(({ game }) => game), ['Arena'])
  assert.deepEqual([again().aim, again().lobby.state.profile.name], [[1.25, 1], 'Noor'], 'after a reload too')
  lobby.setLocal('arena', { volume: 50 })
  const { sensitivity, zoomSensitivity } = lobby.localSettings('arena')
  assert.deepEqual([[sensitivity, zoomSensitivity], again().aim, lobby.state.unsaved], [[1.25, 1], [1.25, 1], false])
})

test('a round that fits where the choices do not still leaves a new player new', () => {
  const round = (lobby: object) => {
    const room = lobby as { played: string; record(room: object): void }
    room.played = 'one'
    room.record({ result: { match: { id: 'one', gameId: 'arena', mapId: arena.games[0]!.maps[0]!.id, players: [{ id: '' }] }, winner: null, scores: {}, teamScores: {} } })
  }
  // The last one takes the round, but nothing that says who played it.
  for (const [room, rounds, key] of [[160, 1, ''], [20, 0, ''], [160, 0, 'gamelobby.profile']] as const) {
    clear()
    blocked = full = true
    const { lobby } = again()
    lobby.remember({ name: 'Somebody with a name', theme: 'dark' })
    for (const id of ['arena', 'signal', 'orbit', 'another-game', 'one-more-game']) lobby.favor(id, true)
    lobby.setLocal('arena', { sensitivity: 3, zoomSensitivity: 2, volume: 50 })
    blocked = full = false
    largest = room
    refused = key
    round(lobby)
    assert.deepEqual([lobby.state.rounds.length, lobby.state.unsaved], [rounds, true], `${room} characters`)
    largest = Infinity
    refused = ''
    assert.deepEqual(again().aim, [1.25, 1], `${room} characters`)
    // Once there is space, every choice that waited is stored.
    lobby.setLocal('arena', { volume: 40 })
    assert.deepEqual([again().aim, again().lobby.state.profile.favorites.length], [[3, 2], 5])
  }
})

test('a favorite taken out and added again comes last, also when the first of the two could not be stored', () => {
  const { lobby: a } = start('{"favorites":["arena","signal"]}'), stored = () => JSON.parse(storage['gamelobby.profile']!).favorites
  full = true
  a.favor('arena', false)
  full = false
  a.favor('arena', true)
  assert.deepEqual([stored(), a.state.profile.favorites, a.state.unsaved], [['signal', 'arena'], ['signal', 'arena'], false])
  full = true
  a.favor('signal', false)
  a.favor('signal', true)
  assert.equal(a.state.unsaved, true, 'the new order still waits')
  a.favor('arena', false)
  a.favor('arena', true)
  full = false
  assert.deepEqual([a.state.profile.favorites, a.state.unsaved], [['signal', 'arena'], false], 'back in the order that is stored')
})

test('a change that is taken back leaves nothing to warn about', () => {
  const { lobby: a } = start('{"name":"Noor","theme":"light"}')
  full = true
  a.remember({ theme: 'dark' })
  assert.equal(a.state.unsaved, true)
  a.favor('arena', true)
  a.remember({ theme: 'light' })
  assert.equal(a.state.unsaved, true, 'the favorite still waits')
  a.favor('arena', false)
  full = false
  assert.equal(a.state.unsaved, false)
})

test('the warning goes when another window stores the same as this one could not', () => {
  const { lobby: a } = start('{"name":"Noor"}'), heard = hear, b = again().lobby
  full = true
  a.remember({ theme: 'dark' })
  a.favor('arena', true)
  full = false
  b.remember({ theme: 'dark' })
  heard({ key: 'gamelobby.profile' })
  assert.equal(a.state.unsaved, true, 'the favorite still waits')
  b.favor('arena', true)
  heard({ key: 'gamelobby.profile' })
  assert.equal(a.state.unsaved, false)
  full = true
  a.remember({ theme: 'light' })
  full = false
  ;(a as unknown as { saved(kept: boolean, round: boolean): void }).saved(false, true)
  b.remember({ theme: 'light' })
  heard({ key: 'gamelobby.profile' })
  assert.equal(a.state.unsaved, true, 'a lost round stays lost')
})

test('a dismissed warning that is settled does not hide the next one', () => {
  const { lobby: a } = start('{"name":"Noor"}'), heard = hear, b = again().lobby
  full = true
  a.remember({ theme: 'dark' })
  a.dismissUnsaved()
  a.favor('arena', true)
  assert.equal(a.state.unsaved, false, 'the player knows')
  a.favor('arena', false)
  full = false
  b.remember({ theme: 'dark' })
  heard({ key: 'gamelobby.profile' })
  full = true
  a.favor('arena', true)
  full = false
  assert.equal(a.state.unsaved, true)
})

test('the warning goes when another window leaves the favorites in the order that waited here', () => {
  const { lobby: a } = start('{"favorites":["arena","signal"]}'), heard = hear, b = again().lobby
  full = true
  a.favor('arena', false)
  a.favor('arena', true)
  full = false
  assert.equal(a.state.unsaved, true)
  b.favor('signal', false)
  heard({ key: 'gamelobby.profile' })
  assert.deepEqual([a.state.profile.favorites, a.state.unsaved], [['arena'], false])
})

test('a dismissed warning is over as soon as nothing waits, whoever finds that out', () => {
  // The news of the other window comes after the next change here.
  const { lobby: a } = start('{"name":"Noor"}'), heard = hear, b = again().lobby
  full = true
  a.remember({ theme: 'dark' })
  a.dismissUnsaved()
  full = false
  b.remember({ theme: 'dark' })
  full = true
  a.favor('arena', true)
  assert.equal(a.state.unsaved, true)
  heard({ key: 'gamelobby.profile' })
  full = false
  assert.deepEqual([a.state.unsaved, a.state.profile.favorites], [true, ['arena']])

  // This window could not look when it opened.
  clear()
  blocked = full = true
  const { lobby: c } = again(), told = hear
  c.remember({ theme: 'dark' })
  c.dismissUnsaved()
  blocked = full = false
  again().lobby.remember({ theme: 'dark' })
  told({ key: 'gamelobby.profile' })
  full = true
  c.favor('arena', true)
  full = false
  assert.equal(c.state.unsaved, true)
})

test('a dismissed warning about a round does not hide a choice that could not be stored', () => {
  const { lobby: a } = start('{"name":"Noor"}'), lose = () => (a as unknown as { saved(kept: boolean, round: boolean): void }).saved(false, true)
  lose()
  a.dismissUnsaved()
  lose()
  assert.equal(a.state.unsaved, false, 'the next round that is lost says nothing new')
  full = true
  a.setLocal('arena', { sensitivity: 3 })
  assert.equal(a.state.unsaved, true)
  a.dismissUnsaved()
  a.setLocal('arena', { sensitivity: 4 })
  assert.equal(a.state.unsaved, false, 'the player knows that something waits')
  full = false
  a.setLocal('arena', { sensitivity: 5 })

  // Taken back while nobody could look. Nothing waits after that, so the next choice is news again.
  blocked = full = true
  a.remember({ theme: 'dark' })
  a.dismissUnsaved()
  a.remember({ theme: 'system' })
  a.favor('arena', true)
  blocked = full = false
  assert.equal(a.state.unsaved, true)
})

test('a new player stays one when the browser forgets everything while another window is open', () => {
  start()
  const { lobby } = again()
  clear()
  lobby.remember({ name: 'Noor' })
  assert.deepEqual(again().aim, [1.25, 1])
  start('{"name":"Noor"}')
  const old = again().lobby
  clear()
  old.remember({ name: 'Ada' })
  assert.deepEqual(again().aim, [2, 0.85], 'and an old one too')
})

test('a favorite that another window takes out and adds again comes last', () => {
  const { lobby: a } = start('{"favorites":["arena","signal"]}'), heard = hear, b = again().lobby
  full = true
  a.favor('orbit', true)
  full = false
  for (const on of [false, true]) {
    b.favor('arena', on)
    heard({ key: 'gamelobby.profile' })
  }
  a.remember({ name: 'Ada' })
  assert.deepEqual(JSON.parse(storage['gamelobby.profile']!).favorites, ['signal', 'orbit', 'arena'])
})

test('a color on its way to the party counts when another choice comes after it', () => {
  const color = { id: 'color', kind: 'choice', label: 'Armour', default: 'amber', options: ['amber', 'sky'].map(value => ({ value, label: value })) } as Setting
  clear()
  const a = new Lobby({ ...arena, games: [{ ...arena.games[0]!, playerSettings: [color] }] }, () => {}), sent: unknown[] = []
  const room = { phase: 'lobby', gameId: 'arena', players: [{ id: 'me', name: '', settings: { color: 'amber' } }], seats: [], gameSettings: {}, mapSettings: {} }
  Object.assign(a, { confirmed: room, send: (command: { value: unknown }) => { sent.push(command.value) } })
  Object.assign(a.state, { selfId: 'me', room, link: 'online' })
  a.personalize('arena', 'color', 'sky')
  const { take } = a as unknown as { take(change: (profile: typeof a.state.profile) => typeof a.state.profile): void }
  take(profile => ({ ...profile, games: { arena: { player: { color: 'amber' } } } }))
  assert.deepEqual(sent, ['sky', 'amber'])
})

test('what counts as stored before a choice is what this window stored last', () => {
  for (const other of [undefined, 'light'] as const) {
    const { lobby: a } = start('{"name":"Noor","theme":"light"}'), b = again().lobby
    a.remember({ theme: 'dark' })
    blocked = full = true
    a.remember({ theme: 'system' })
    blocked = full = false
    if (other) b.remember({ theme: other })
    a.remember({ name: 'Ada' })
    const { name, theme } = JSON.parse(storage['gamelobby.profile']!)
    assert.deepEqual([name, theme, a.state.profile.theme], ['Ada', other ?? 'system', other ?? 'system'], 'what shows is what is stored')
  }
})

test('an answer about the account leaves what another window stored meanwhile', async t => {
  // Two windows share the storage. Each of them hears about the other only when the browser tells it.
  const color = { id: 'color', kind: 'choice', label: 'Armour', default: 'amber', options: ['amber', 'sky', 'mint'].map(value => ({ value, label: value })) } as Setting
  const worn: Catalog = { ...arena, games: [{ ...arena.games[0]!, playerSettings: [color] }] }, rest = () => new Promise(done => setImmediate(done))
  const snapshot = { type: 'settings', version: 1, preferences: { theme: 'dark' }, reviewed: { arena: { player: ['color'] } } } as const
  const session = { type: 'session', expiresAt: Date.now() + 1e6, readSettings: async () => snapshot, updateSettings: async () => snapshot, status: async () => ({ type: 'active' }), revoke: async () => ({ type: 'revoked' }) }
  const client = { request: async () => ({ type: 'pending', verify: async () => session }) } as unknown as Client
  const stored = () => JSON.parse(storage['gamelobby.profile']!)
  for (const told of [false, true]) {
    clear()
    storage['gamelobby.profile'] = JSON.stringify({ name: 'Noor', theme: 'light', games: { arena: { player: { color: 'sky' } } } })
    const a = new Lobby(worn, () => {}, undefined, false, undefined, client), heard = hear, b = new Lobby(worn, () => {}), { account } = a
    t.after(() => account!.leave())
    await account!.ask('noor@example.com')
    await account!.verify('12345678')
    account!.sync(true)
    await rest()
    const view = account!.view
    assert.deepEqual(view().differences, [{ id: 'theme', here: 'light', account: 'dark' }, { id: 'arena/player/color', here: 'sky', account: 'amber' }])
    b.personalize('arena', 'color', 'mint')
    if (told) heard({ key: 'gamelobby.profile' })
    const decide = () => account!.decide({ theme: 'account', 'arena/player/color': 'account' }, view().differences)
    // Something that both windows share is not decided before the player saw it.
    b.remember({ theme: 'system' })
    decide()
    assert.deepEqual([view().sync, view().differences[0]!.here, stored().theme], ['differs', 'system', 'system'])
    decide()
    await rest()
    assert.deepEqual([a.state.profile.theme, a.state.profile.games.arena!.player!.color], ['dark', 'amber'])
    assert.deepEqual([stored().theme, stored().games.arena.player.color], ['dark', 'mint'], 'the colour belongs to the player of the other window')
    a.personalize('arena', 'color', 'sky')
    assert.equal(stored().games.arena.player.color, 'sky', 'a press in this window still counts')
    await account!.leave()
  }

  // The same with a colour that this window could not store, and with an answer while nobody can look into the storage.
  clear()
  storage['gamelobby.profile'] = JSON.stringify({ name: 'Noor', theme: 'light' })
  const a = new Lobby(worn, () => {}, undefined, false, undefined, client), heard = hear, b = new Lobby(worn, () => {}), { account } = a, view = account!.view
  t.after(() => account!.leave())
  full = true
  a.personalize('arena', 'color', 'sky')
  full = false
  b.personalize('arena', 'color', 'mint')
  heard({ key: 'gamelobby.profile' })
  await account!.ask('noor@example.com')
  await account!.verify('12345678')
  account!.sync(true)
  await rest()
  account!.decide({ theme: 'account', 'arena/player/color': 'account' }, view().differences)
  await rest()
  assert.deepEqual([a.state.profile.games.arena!.player!.color, stored().games.arena.player.color, stored().theme], ['amber', 'mint', 'dark'])
  a.remember({ theme: 'light' })
  await rest()
  account!.check()
  await rest()
  blocked = full = true
  account!.sync(false)
  account!.sync(true)
  await rest()
  account!.decide(Object.fromEntries(view().differences.map(({ id }) => [id, 'here' as const])), view().differences)
  await rest()
  blocked = full = false
  await rest()
  assert.deepEqual([a.state.profile.theme, stored().theme], ['light', 'light'])
  await account!.leave()
})

test('an answer about the account that could not be stored replaces nothing the player did not see', async t => {
  const rest = () => new Promise(done => setImmediate(done)), key = 'gamelobby.profile', stored = () => JSON.parse(storage[key]!)
  const crosshair = { id: 'crosshair', kind: 'choice', label: 'Crosshair', default: 'dot', options: ['dot', 'ring'].map(value => ({ value, label: value })) } as Setting
  const known: Catalog = { ...arena, games: [{ ...arena.games[0]!, localSettings: [...arena.games[0]!.localSettings, crosshair] }, { ...arena.games[0]!, id: 'orbit' }] }
  // What both sides have stands in the order that shows, and what another window adds comes last.
  {
    const { lobby } = start('{"favorites":["signal"]}'), { take } = lobby as unknown as { take(change: (profile: typeof lobby.state.profile) => typeof lobby.state.profile): void }
    for (const down of [false, true]) {
      storage[key] = '{"favorites":["signal"]}'
      hear({ key })
      full = down
      take(profile => ({ ...profile, favorites: ['arena', ...profile.favorites] }))
      full = false
      if (down) storage[key] = '{"favorites":["signal","orbit"]}'
      lobby.remember({ name: down ? 'Ada' : 'Noor' })
      assert.deepEqual(stored().favorites, ['arena', 'signal', ...down ? ['orbit'] : []])
    }
  }
  const snapshot = { type: 'settings', version: 1, preferences: { favorites: ['arena'], games: { arena: { local: { crosshair: 'ring' } } } }, reviewed: { arena: { local: ['crosshair'] }, orbit: {} } } as const
  const session = { type: 'session', expiresAt: Date.now() + 1e6, readSettings: async () => snapshot, updateSettings: async () => snapshot, status: async () => ({ type: 'active' }), revoke: async () => ({ type: 'revoked' }) }
  const client = { request: async () => ({ type: 'pending', verify: async () => session }) } as unknown as Client
  async function accept(a: InstanceType<typeof Lobby>) {
    const account = a.account!
    t.after(() => account.leave())
    await account.ask('noor@example.com')
    await account.verify('12345678')
    account.sync(true)
    await rest()
    const { differences } = account.view()
    assert.deepEqual(differences.map(({ id, account }) => [id, account]), [['favorites', ['arena']], ['arena/local/crosshair', 'ring']])
    account.decide(Object.fromEntries(differences.map(({ id }) => [id, 'account' as const])), differences)
    await rest()
    await account.leave()
  }
  // Full storage, and the other window adds a favorite before this one can store its own.
  clear()
  storage[key] = '{"name":"Noor"}'
  const a = new Lobby(known, () => {}, undefined, false, undefined, client), heard = hear, b = new Lobby(known, () => {})
  full = true
  await accept(a)
  full = false
  b.favor('orbit', true)
  heard({ key })
  a.remember({ name: 'Ada' })
  assert.deepEqual([stored().favorites.toSorted(), stored().games.arena.local.crosshair], [['arena', 'orbit'], 'ring'])
  // Two choices before anybody could look. The second one is as good as the first.
  for (const [text, theme] of [[undefined, 'dark'], ['{"theme":"light"}', 'light']] as const) {
    clear()
    blocked = full = true
    const lobby = again().lobby
    lobby.remember({ theme: 'light' })
    ;(lobby as unknown as { take(change: (profile: typeof lobby.state.profile) => typeof lobby.state.profile): void }).take(profile => ({ ...profile, theme: 'dark' }))
    blocked = full = false
    if (text) storage[key] = text
    lobby.remember({ name: 'Ada' })
    assert.deepEqual([stored().theme, lobby.state.profile.theme], [theme, theme], text ?? 'nothing stored')
  }
  // Nobody could look from the start, and a newer version chose something that this one does not know.
  storage[key] = '{"name":"Noor","games":{"arena":{"aim":"old","local":{"crosshair":"future"}}}}'
  blocked = full = true
  const c = new Lobby(known, () => {}, undefined, false, undefined, client)
  await accept(c)
  blocked = full = false
  c.remember({ name: 'Mila' })
  assert.deepEqual([stored().name, stored().favorites, stored().games.arena.local.crosshair], ['Mila', ['arena'], 'future'])
})

test('a choice in any field waits until it can be stored, beside what another window chose', () => {
  type App = InstanceType<typeof Lobby>
  // The type asks for every field. Each change leaves something else behind than what was there.
  const choose: Record<keyof Profile, (lobby: App) => void> = {
    name: lobby => lobby.remember({ name: 'Ada' }),
    theme: lobby => lobby.remember({ theme: 'dark' }),
    scale: lobby => lobby.remember({ scale: undefined }),
    fullscreen: lobby => lobby.remember({ fullscreen: false }),
    ahead: lobby => lobby.remember({ ahead: 0 }),
    documents: lobby => lobby.placeDocuments({ share: 0.4 }),
    favorites: lobby => lobby.favor('arena', true),
    folded: lobby => lobby.fold('recent', false),
    games: lobby => lobby.setLocal('arena', { sensitivity: 3 })
  }
  const stored = (): Profile => JSON.parse(storage['gamelobby.profile']!)
  for (const field of Object.keys(choose) as (keyof Profile)[]) {
    const { lobby } = start('{"name":"Noor","theme":"light","scale":125,"folded":["recent"]}'), before = JSON.stringify(stored()[field])
    full = true
    choose[field](lobby)
    full = false
    assert.deepEqual([JSON.stringify(stored()[field]), lobby.state.unsaved], [before, true], field)
    lobby.favor('other', true)
    assert.notEqual(JSON.stringify(stored()[field]), before, field)
    assert.deepEqual([stored()[field], lobby.state.unsaved], [lobby.state.profile[field], false], field)
  }

  // Within a field every choice stands by itself.
  const { lobby: a } = start('{"name":"Noor","documents":{"place":"page"},"folded":["recent"]}'), heard = hear, b = again().lobby
  full = true
  a.placeDocuments({ share: 0.4 })
  a.fold('favorites', true)
  full = false
  b.placeDocuments({ place: 'side' })
  b.fold('recent', false)
  b.remember({ scale: 110, ahead: 512 })
  heard({ key: 'gamelobby.profile' })
  a.remember({ name: 'Ada' })
  const { name, scale, ahead, documents, folded } = stored()
  assert.deepEqual({ name, scale, ahead, documents, folded }, { name: 'Ada', scale: 110, ahead: 512, documents: { place: 'side', share: 0.4 }, folded: ['favorites'] })
  // A later choice of the same thing in another window is newer.
  full = true
  a.placeDocuments({ place: 'window' })
  a.remember({ ahead: 0 })
  full = false
  b.placeDocuments({ place: 'page' })
  b.remember({ ahead: 128 })
  a.remember({ name: 'Mila' })
  assert.deepEqual([stored().documents, stored().ahead], [{ place: 'page', share: 0.4 }, 128])
  assert.deepEqual([a.state.profile.documents, a.state.profile.ahead], [{ place: 'page', share: 0.4 }, 128])
})
