import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SelectedRoom } from '../../shared/protocol'
import { guideDocument, mapParts } from '../../web/guide'
import { findMap } from '../../web/rules'
import { catalog, moded, states } from './fixtures'

test('a redraw can meet a guide that closed, loaded again or went to a different site', () => {
  const blank = {} as Document
  const page = { document: blank, closed: false } as Window
  assert.equal(guideDocument(page), blank)
  const next = {} as Document
  Object.assign(page, { document: next })
  assert.equal(guideDocument(page), next)
  Object.assign(page, { closed: true })
  assert.equal(guideDocument(page), undefined)
  Object.assign(page, { closed: false })
  Object.defineProperty(page, 'document', { get() { throw new DOMException('Other origin', 'SecurityError') } })
  assert.equal(guideDocument(page), undefined)
})

const game = moded.games[0]!, [sluice, heliostat] = game.maps
/** A party of four on Sluice that plays Team deathmatch. */
const versus = states['modes-chosen']!.room as SelectedRoom
const titles = (...given: Parameters<typeof mapParts>) => mapParts(...given).map(({ name, mode, sections }) => [name, mode, ...sections.map(({ title }) => title)])

test('the guide of a map is about the mode the party plays there', () => {
  assert.deepEqual(titles(game, sluice, { ...versus, modeId: undefined }), [['Sluice', 'Flood control', 'Raise your water', 'Good to know']])
  assert.deepEqual(mapParts(game, sluice, versus), [{ id: 'sluice', name: 'Sluice', image: sluice!.image, mode: 'Team deathmatch', description: 'Two teams on the same routes. Bring down the other side.', sections: [] }])
  // The party hands over the map with the rules of its mode already in place.
  assert.deepEqual(mapParts(game, findMap(moded, versus), versus), mapParts(game, sluice, versus))
})

test('a round keeps the guide of its own mode', () => {
  const round: SelectedRoom = { ...versus, phase: 'playing', match: { ...states['modes-loading']!.room!.match!, modeId: 'deathmatch' } }
  assert.deepEqual(titles(game, sluice, round), [['Sluice', 'Free-for-all deathmatch']])
  assert.deepEqual(titles(game, sluice, { ...round, phase: 'lobby' }), [['Sluice', 'Team deathmatch']])
})

test('anywhere else the guide is about the standard mode and says so', () => {
  const standard = [['Sluice', 'Flood control', 'Raise your water', 'Good to know'], ['Heliostat', 'Hold the light', 'Hold the light']]
  assert.deepEqual(titles(game, undefined, null), standard)
  assert.deepEqual(titles(game, undefined, versus), standard, 'the library, also for a party')
  assert.deepEqual(titles(game, sluice, null), standard.slice(0, 1), 'after leaving the party')
  assert.deepEqual(titles(game, heliostat, versus), standard.slice(1), 'another map than that of the party')
  // A map with one way to play has no mode to name.
  assert.deepEqual(titles(catalog.games[0]!, catalog.games[0]!.maps[0], null), [['Sluice', undefined, 'Raise your water', 'Good to know']])
})

test('what the options do comes from the settings of the same mode', () => {
  const choice = (label: string) => ({ id: 'pace', label, kind: 'choice' as const, default: 'a', options: [{ value: 'a', label: 'A', description: 'Steady.' }, { value: 'b', label: 'B' }] })
  const map = { ...sluice!, guide: undefined, settings: [choice('Tide')], modes: sluice!.modes!.map(mode => ({ ...mode, settings: [choice('Pace')] })) }
  const own = { ...game, maps: [map] }
  assert.deepEqual(titles(own, map, versus), [['Sluice', 'Team deathmatch', 'Pace']])
  assert.deepEqual(titles(own, map, null), [['Sluice', 'Flood control', 'Tide']])
  assert.deepEqual(titles(own, undefined, null), [['Sluice', 'Flood control', 'Tide']], 'a map needs no guide of its own for that')
  // One way to play and no guide, as a small game may have it.
  const plain = { ...map, modes: undefined, modeName: undefined }
  for (const chosen of [plain, undefined]) assert.deepEqual(titles({ ...game, maps: [plain] }, chosen, null), [['Sluice', undefined, 'Tide']])
  const silent = { ...plain, settings: [] }
  for (const chosen of [silent, undefined]) assert.deepEqual(titles({ ...game, maps: [silent] }, chosen, null), [], 'nothing to tell')
  assert.deepEqual(titles(own, map, { ...versus, modeId: 'unknown' }), [], 'an unknown mode never passes for the standard one')
})
