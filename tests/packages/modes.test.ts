import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  defaults, hasMode, preferredMode, resolveMode, statColumns, validSettings,
  type Catalog, type ModeDefinition
} from '../../sdk/catalog'
import { validateGame } from '../../scripts/manifest'
import { definition } from './fixture'

function fixture() {
  const game = definition()
  game.settings.push({ id: 'crew', label: 'Crew', kind: 'number', min: 0, max: 8, step: 1, default: 4 })
  const [solo, pairs] = game.maps
  solo.fill = 'crew'
  pairs.teamBalance = { target: 'equal', fill: 'practice' }
  pairs.teamScoreLabel = 'Points'
  pairs.modeName = 'Double score'
  const quick: ModeDefinition = {
    id: 'quick', name: 'Quick play', description: 'First tap wins.', format: 'Individual',
    teams: [], settings: [], fill: 'crew'
  }
  pairs.modes = [quick]
  solo.modeName = 'Solo taps'
  solo.modes = [{
    id: 'together', name: 'Pairs', description: 'Tap for your side.', format: 'Two teams',
    teams: pairs.teams, teamBalance: { target: 'equal', fill: 'crew' }, teamScoreLabel: 'Taps',
    settings: [{ id: 'fast', label: 'Quick finish', kind: 'toggle', default: true }],
    stats: [{ id: 'bonus', label: 'Bonus' }]
  }]
  return game
}

test('changing mode replaces all rules but keeps the map, artwork, package size and capacity', () => {
  const game = validateGame(fixture())
  const [solo, pairs] = game.maps.map(map => ({ ...map, bytes: 42 }))
  const original = structuredClone(pairs)
  assert.equal(resolveMode(pairs), pairs)
  const quick = resolveMode(pairs, 'quick')!
  assert.equal(quick.id, 'double')
  assert.equal(quick.name, 'Double')
  assert.equal(quick.bytes, 42)
  assert.equal(quick.image, pairs.image)
  assert.equal(quick.minPlayers, pairs.minPlayers)
  assert.equal(quick.maxPlayers, pairs.maxPlayers)
  assert.equal(quick.description, 'First tap wins.')
  assert.equal(quick.format, 'Individual')
  assert.deepEqual(quick.teams, [])
  assert.equal(quick.fill, 'crew')
  assert.equal(quick.teamBalance, undefined)
  assert.equal(quick.teamScoreLabel, undefined)
  assert.deepEqual(statColumns(game, quick), game.stats)
  assert.deepEqual(defaults(quick.settings), {})
  assert.equal(validSettings(quick.settings, { goal: 3 }), false)
  assert.deepEqual(pairs, original)
  assert.deepEqual(statColumns(game, pairs).map(s => s.id), ['taps', 'bonus'])

  const together = resolveMode(solo, 'together')!
  assert.equal(together.fill, undefined)
  assert.deepEqual(together.teamBalance, { target: 'equal', fill: 'crew' })
  assert.equal(together.teamScoreLabel, 'Taps')
  assert.deepEqual(together.teams, pairs.teams)
  assert.deepEqual(statColumns(game, together).map(s => s.id), ['taps', 'bonus'])
  assert.deepEqual(defaults(together.settings), { fast: true })
})

test('only preferences fall back when a map lacks a mode, even across games', () => {
  const games = [definition(), { ...fixture(), id: 'orbit' }].map(game => ({
    ...game, coreBytes: 150, maps: game.maps.map(map => ({ ...map, bytes: 42 }))
  }))
  const catalog: Catalog = { protocolVersion: 2, revision: 'local', games }
  for (const id of [null, 7, {}, '', 'Quick', 'toString', 'relay', 'double']) assert.equal(hasMode(catalog, id), false)
  assert.ok(hasMode(catalog, 'quick'))
  const legacy = games[0].maps[1]
  assert.equal(resolveMode(legacy), legacy)
  for (const map of [legacy, games[1].maps[0]]) {
    assert.equal(preferredMode(map, 'quick'), undefined)
    assert.equal(resolveMode(map, 'quick'), undefined)
    assert.equal(resolveMode(map, preferredMode(map, 'quick')), map)
  }
  const available = games[1].maps[1]
  assert.equal(preferredMode(available), undefined)
  assert.equal(preferredMode(available, 'quick'), 'quick')
  assert.equal(resolveMode(available, ''), undefined)
})

test('alternative rules have independent IDs and the same checks as the default rules', () => {
  const game = fixture()
  const [solo, pairs] = game.maps
  const quick = pairs.modes![0]
  solo.modes!.push(quick) // A shared ID lets the host carry a choice from map to map.
  assert.equal(validateGame(game), game)
  function reject(change: Partial<ModeDefinition>, suffix: string) {
    const bad = fixture()
    Object.assign(bad.maps[1].modes![0], change)
    assert.throws(() => validateGame(bad), { pointer: '/maps/1/modes/0' + suffix })
  }
  reject({ id: 'constructor' }, '/id')
  reject({ name: '   ' }, '/name')
  reject({ stats: game.stats }, '/stats/0/id')
  reject({ stats: Array.from({ length: 32 }, (_, i) => ({ id: 's' + i, label: 'S' + i })) }, '')
  reject({ fill: 'missing' }, '/fill')
  reject({ teamScoreLabel: 'Rounds' }, '/teamScoreLabel')
  reject({ teamBalance: { target: 'equal' } }, '/teamBalance')
  reject({ teams: pairs.teams }, '/fill')
  reject({ teams: [pairs.teams[0], pairs.teams[0]] }, '/teams/1/id')
  reject({ settings: [{ id: 'time', label: 'Time', kind: 'number', default: 3, min: 2, max: 8, step: 2 }] }, '/settings/0/default')
  const unnamed = fixture()
  delete unnamed.maps[0].modeName
  assert.throws(() => validateGame(unnamed), { pointer: '/maps/0', message: /modeName/ })
  delete unnamed.maps[0].modes
  assert.equal(validateGame(unnamed), unnamed)
  const capped = fixture()
  capped.maps[0].maxPlayers = 1
  assert.throws(() => validateGame(capped), { pointer: '/maps/0/modes/0/teamBalance' })

  for (const extra of [{ image: 'other.png' }, { maxPlayers: 64 }, { modes: [quick] }, { teams: undefined }]) {
    const bad = fixture()
    Object.assign(bad.maps[1].modes![0], extra)
    assert.throws(() => validateGame(bad), { pointer: '/maps/1/modes/0' })
  }
  pairs.modes = [quick, quick]
  assert.throws(() => validateGame(game), { pointer: '/maps/1/modes/1/id' })
  pairs.modes = Array.from({ length: 8 }, (_, i) => ({ ...quick, id: 'quick-' + i }))
  assert.equal(validateGame(game), game)
  pairs.modes.push(quick)
  assert.throws(() => validateGame(game), { pointer: '/maps/1/modes' })
})
