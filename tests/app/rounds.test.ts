import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { Result } from '../../shared/protocol'
import { addRound, clearRounds, loadRounds, roundOf, type Round } from '../../web/rounds'
import { loadProfile, saveProfile } from '../../web/profile'
import { catalog } from './fixtures'

const store = new Map<string, string>()
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value),
  removeItem: (key: string) => store.delete(key)
} })
beforeEach(() => store.clear())

const players = [['a', 'ebb'], ['b', 'flood']].map(([id, team]) => ({ id: id!, name: 'Friend ' + id, team: team!, settings: {} }))
const result = (patch: Partial<Result>): Result => ({
  match: { id: 'match-id', hostId: 'a', players, gameId: 'arena', mapId: 'sluice', gameSettings: {}, mapSettings: {} },
  scores: { a: 7, b: 3 }, teamScores: {}, winner: null, stats: { a: { kills: 7, deaths: 2 } }, ...patch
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
    stats: [{ label: 'Kills', value: 7 }, { label: 'Deaths', value: 2 }, { label: 'Hit %', value: 0 }] })
})

test('holds fifty rounds, newest first, and clears', () => {
  for (let n = 0; n < 60; n++) addRound({ ...seen({})!, at: n })
  assert.deepEqual([loadRounds().length, loadRounds()[0]!.at, loadRounds().at(-1)!.at], [50, 59, 10])
  clearRounds()
  assert.equal(store.size, 0)
})

test('survives damaged and blocked storage', () => {
  const good = seen({})!
  const bad: unknown[] = [null, 5, {}, { ...good, at: 1e300 }, { ...good, outcome: 'cheated' }, { ...good, stats: [null] }, { ...good, map: {} }]
  store.set('gamelobby.rounds', JSON.stringify([...bad, good]))
  assert.deepEqual(loadRounds(), [good] satisfies Round[])
  for (const text of ['{', '{}', '"x"']) {
    store.set('gamelobby.rounds', text)
    assert.deepEqual(loadRounds(), [])
  }
  store.set('gamelobby.rounds', JSON.stringify([good]))
  const { setItem, removeItem } = localStorage
  localStorage.setItem = localStorage.removeItem = () => { throw new Error('Quota') }
  assert.equal(addRound({ ...good, at: 2000 }), false)
  assert.equal(clearRounds(), false)
  assert.equal(saveProfile(profile => ({ ...profile, record: false })), false)
  assert.deepEqual(loadRounds(), [good], 'what could not be cleared is still there')
  Object.assign(localStorage, { setItem, removeItem })
  assert.equal(clearRounds(), true)
  assert.deepEqual(loadRounds(), [])
})

test('drops anything else that was put in storage', () => {
  const good = seen({})!
  store.set('gamelobby.rounds', JSON.stringify([{ ...good, name: 'River', stats: [{ ...good.stats[0], url: 'http://host/#join=X' }] }]))
  assert.equal(addRound({ ...good, at: 2000 }), true)
  assert.doesNotMatch(store.get('gamelobby.rounds')!, /River|join/)
  const long = 'x'.repeat(81)
  for (const bad of [{ ...good, map: long }, { ...good, stats: [{ label: long, value: 1 }] }, { ...good, stats: Array(33).fill(good.stats[0]) }]) {
    store.set('gamelobby.rounds', JSON.stringify([bad]))
    assert.deepEqual(loadRounds(), [])
  }
})

test('changes only its own part of a profile another window wrote', () => {
  store.set('gamelobby.profile', JSON.stringify({ name: 'Morgan', record: false }))
  assert.equal(saveProfile(profile => ({ ...profile, theme: 'dark' })), true)
  assert.deepEqual([loadProfile().name, loadProfile().record, loadProfile().theme], ['Morgan', false, 'dark'])
})
