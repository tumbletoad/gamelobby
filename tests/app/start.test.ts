import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog, Setting } from '../../sdk/index'
import { catalog } from './fixtures'

let full = false
// Entries are plain properties and methods are not, as in a browser.
const storage: Record<string, string> = Object.create({
  getItem(this: Record<string, string>, key: string) { return Object.hasOwn(this, key) ? this[key] : null },
  setItem(this: Record<string, string>, key: string, text: string) { if (full) throw new Error('Full'); this[key] = text },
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
const arena: Catalog = { ...catalog, games: [{ ...catalog.games[0]!, id: 'arena', localSettings: [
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
