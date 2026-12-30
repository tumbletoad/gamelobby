import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accepts, acceptsKey, defaults, validSettings, type GameDefinition, type Setting } from '../../sdk/catalog'
import { validateGame } from '../../scripts/manifest'
import { definition } from './fixture'

test('a map selects rules while the game, player and local fields stay distinct', () => {
  const game = validateGame(definition())
  assert.deepEqual(defaults(game.settings), { practice: false })
  assert.deepEqual(defaults(game.maps[0].settings), { goal: 3 })
  assert.deepEqual(defaults(game.playerSettings), { badge: 'sky' })
  assert.deepEqual(defaults(game.localSettings), { tap: 'Space', volume: 0.5 })
  for (const fields of [game.settings, game.maps[0].settings, game.playerSettings, game.localSettings]) {
    assert.ok(validSettings(fields, defaults(fields)))
    assert.equal(validSettings(fields, { ...defaults(fields), extra: true }), false)
    assert.equal(validSettings(fields, {}), false)
  }
  assert.ok(validSettings(game.playerSettings, { badge: 'mint' }))
  assert.ok(!validSettings(game.playerSettings, { badge: 'rose' }))
  assert.ok(!validSettings(game.playerSettings, Object.create({ badge: 'sky' })))
  assert.ok(!validSettings([], []))
  assert.ok(!validSettings([], null))
})

test('stepped settings accept decimal round-off but never silently round bad input', () => {
  const field: Setting = { kind: 'number', label: 'Gain', id: 'gain', min: -1, max: 1, step: 0.1, default: 0 }
  for (const v of [-1, -0.5, 0.1 + 0.2, 1]) assert.equal(accepts(field, v), true)
  for (const v of [0.12, -1.1, 1.1, Infinity, NaN, '0', false, null]) assert.equal(accepts(field, v), false)
})

test('games and maps may request percentages, never an arbitrary formatter', () => {
  const game = definition()
  game.stats = [{ id: 'accuracy', label: 'Accuracy', format: 'percent' }]
  game.maps[0].stats = [{ id: 'control', label: 'Control', format: 'percent' }]
  assert.equal(validateGame(game), game)
  for (const column of [game.stats[0], game.maps[0].stats[0]]) {
    for (const format of ['%', 'Percent', '', null, 1, {}]) {
      Object.assign(column, { format })
      assert.throws(() => validateGame(game), /format/)
    }
    column.format = 'percent'
  }
})

test('one game and the chosen map share a single set of up to 32 stat IDs', () => {
  const game = definition()
  const map = game.maps[0]
  map.stats = [{ id: 'bonus', label: 'Chain' }]
  assert.equal(validateGame(game), game) // Another map can use the same local ID.
  map.stats.push({ id: 'taps', label: 'Other' })
  assert.throws(() => validateGame(game), /Duplicate stat/)
  map.stats = Array.from({ length: 31 }, (_, i) => ({ id: 'item' + i, label: 'Item ' + i }))
  assert.equal(validateGame(game), game)
  map.stats.push({ id: 'extra', label: 'Extra' })
  assert.throws(() => validateGame(game), /32/)
  delete game.stats
  assert.equal(validateGame(game), game)
  map.stats[0].id = 'constructor'
  assert.throws(() => validateGame(game), /Reserved stat/)
})

test('key choices are physical, local and leave Escape and modifier shortcuts available', () => {
  for (const code of ['KeyW', 'Mouse4', 'Tab', 'NumpadAdd', 'WheelUp', 'ShiftLeft']) assert.ok(acceptsKey(code))
  for (const code of ['Escape', 'ControlLeft', 'AltRight', 'MetaLeft', 'Keyé', 'Mouse5', 'KeyAB', '']) {
    assert.ok(!acceptsKey(code))
  }
})

test('input options describe complete alternatives and can be omitted', () => {
  const game = definition()
  assert.equal(validateGame(game).inputs, undefined)
  const inputs = ['keyboard-mouse', 'keyboard', 'pointer', 'gamepad', 'touch']
  assert.deepEqual(validateGame({ ...game, inputs }).inputs, inputs)
  assert.deepEqual(validateGame({ ...game, inputs: ['keyboard-mouse'] }).inputs, ['keyboard-mouse'])
  for (const invalid of [null, [], ['stylus'], 'gamepad', ['keyboard', 'keyboard']]) {
    assert.throws(() => validateGame({ ...game, inputs: invalid }), /inputs/)
  }
})

test('game.json rejects invalid structure, ambiguous selectors and unsafe paths', () => {
  const reject = (change: (game: GameDefinition) => void) => {
    const game = definition()
    change(game)
    assert.throws(() => validateGame(game))
  }
  reject(game => { game.id = 'constructor' })
  reject(game => { game.maps = [] })
  reject(game => { game.maps[0].id = '../out' })
  reject(game => { game.image = '../cover.png' })
  reject(game => { game.maps[0].image = 'https://other.invalid/example.webp' })
  reject(game => { game.maps[0].teams.push({ name: 'Team', id: 'team', color: 'var(--x)' }) })
  reject(game => { game.maps[0].minPlayers = 9 })
  reject(game => { game.maps[1].id = 'relay' })
  reject(game => { game.playerSettings[0].default = 'missing' })
  reject(game => { game.localSettings[0].default = 'Escape' })
  reject(game => { game.settings.push(game.localSettings[0]) })
  reject(game => { game.localSettings.push({ ...game.localSettings[0], id: 'second' }) })
  reject(game => { game.localSettings[1].default = 0.56 })
  reject(game => { game.maps[0].settings.push({ ...game.maps[0].settings[0] }) })
  reject(game => { Object.assign(game.maps[0].settings[0], { max: 7.5 }) })
  reject(game => { Object.assign(game, { modes: ['ffa', 'teams'] }) })
  reject(game => { Object.assign(game, { entryPoint: 'https://invalid.invalid' }) })
})
