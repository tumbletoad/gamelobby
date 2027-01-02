import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { accepts, acceptsKey, defaults, validSettings, type GameDefinition, type Setting } from '../../sdk/catalog'
import { ManifestError, validateGame } from '../../scripts/manifest'
import { definition } from './fixture'

test('only an explicit spectator declaration enables game viewing', () => {
  assert.equal(validateGame(definition()).spectators, undefined)
  assert.equal(validateGame({ ...definition(), spectators: true }).spectators, true)
  for (const spectators of [false, 0, 'true', [], null]) {
    assert.throws(() => validateGame({ ...definition(), spectators }), { pointer: '/spectators' })
  }
})

test('a map selects rules while the game, player and local fields stay distinct', () => {
  const game = validateGame(definition())
  assert.deepEqual(defaults(game.settings), { practice: false })
  assert.deepEqual(defaults(game.maps[0].settings), { goal: 3 })
  assert.deepEqual(defaults(game.playerSettings), { badge: 'sky' })
  assert.deepEqual(defaults(game.localSettings), { tap: 'Space', volume: 0.5, lean: 'KeyL', aim: 1.25 })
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

test('individual fill names a single game setting for the total number of players', () => {
  const game = definition()
  const [solo, team] = game.maps
  const field = { id: 'crew', label: 'Crew', kind: 'number' as const, min: 0, max: 12, step: 1, default: 6 }
  game.settings.push(field)
  Object.assign(solo, { fill: field.id })
  assert.equal(validateGame(game), game) // The game can request more than this map holds.
  for (const fill of ['', null, false, 1, {}, 'missing', 'practice', 'goal', 'badge', 'volume']) {
    Object.assign(solo, { fill })
    assert.throws(() => validateGame(game), /fill/)
  }
  Object.assign(solo, { fill: field.id })
  for (const change of [{ min: -1 }, { step: 0.5 }]) {
    game.settings = [{ ...field, ...change }]
    assert.throws(() => validateGame(game), /fill/)
  }
  game.settings = [field]
  Object.assign(team, { fill: field.id })
  assert.throws(() => validateGame(game), /fill/)
  team.teamBalance = { target: 'equal', fill: field.id }
  assert.throws(() => validateGame(game), /fill/)
})

test('only a map with a team score can name its unit', () => {
  const game = definition()
  const [solo, team] = game.maps
  team.teamScoreLabel = 'Rounds won'
  assert.equal(validateGame(game).maps[1].teamScoreLabel, 'Rounds won')
  // A co-operative map can put everyone on one side.
  team.teams.length = 1
  assert.equal(validateGame(game), game)
  solo.teamScoreLabel = 'Rounds won'
  assert.throws(() => validateGame(game), /teamScoreLabel/)
  delete solo.teamScoreLabel
  for (const value of [false, null, 2, {}, '', '  ', 'a\n', 'x\u202ey', 'a'.repeat(81)]) {
    Object.assign(team, { teamScoreLabel: value })
    assert.throws(() => validateGame(game), /teamScoreLabel/)
  }
  team.teamScoreLabel = 'a'.repeat(80)
  assert.equal(validateGame(game), game)
})

test('teamBalance applies only to maps that want equal teams', () => {
  const game = definition()
  const map = game.maps[0]
  const balance = (value: unknown) => Object.assign(map, { teamBalance: value })
  balance({ target: 'equal' })
  assert.throws(() => validateGame(game), /teamBalance/)
  map.teams = [
    { id: 'sun', name: 'Sun', color: '#990000' },
    { id: 'moon', name: 'Moon', color: '#003399' }
  ]
  assert.equal(validateGame(game), game)
  balance({ target: 'equal', fill: 'practice' })
  assert.equal(validateGame(game), game)
  for (const invalid of [{}, true, { target: 'equal', extra: 1 }, { target: 'forced' },
    { target: 'equal', fill: '' }, { target: 'equal', fill: 'goal' }, { target: 'equal', fill: 'missing' }]) {
    balance(invalid)
    assert.throws(() => validateGame(game), /teamBalance/)
  }
  balance({ target: 'equal', fill: 'fillTo' })
  const field = { id: 'fillTo', label: 'Fill', kind: 'number' as const, min: 0, max: 8, step: 2, default: 6 }
  game.settings = [field]
  assert.equal(validateGame(game), game)
  for (const change of [{ min: -2 }, { step: 0.5 }, { default: 6.000000001 }]) {
    game.settings = [{ ...field, ...change }]
    assert.throws(() => validateGame(game), 'default' in change ? /Invalid default/ : /teamBalance/)
  }
  game.settings = [{ ...game.playerSettings[0], id: 'fillTo' }]
  assert.throws(() => validateGame(game), /teamBalance/)
  game.settings = [field]
  map.maxPlayers = 1
  assert.throws(() => validateGame(game), /teamBalance/)
})

test('whole player counts and integer steps stay exact', () => {
  const count: Setting = { kind: 'number', label: 'Crew', id: 'crew', min: 0, max: 8, step: 1, default: 6 }
  for (const n of [0, 1, 6, 8]) assert.ok(accepts(count, n))
  for (const n of [5.999999999, 6.000000001, Number.MIN_VALUE]) {
    assert.equal(accepts(count, n), false)
    const game = definition()
    game.settings = [{ ...count, default: n }]
    assert.throws(() => validateGame(game), /Invalid default/)
    assert.equal(validSettings([count], { crew: n }), false)
  }
  const sparse = { ...count, min: -500_000_000, max: 500_000_000, step: 500_000_000, default: 0 }
  assert.equal(accepts(sparse, 1), false)
  assert.ok(accepts(sparse, 0))
})

test('stepped settings accept decimal round-off but never silently round bad input', () => {
  const field: Setting = { kind: 'number', label: 'Gain', id: 'gain', min: -1, max: 1, step: 0.1, default: 0 }
  for (const v of [-1, -0.5, 0.1 + 0.2, 1]) assert.equal(accepts(field, v), true)
  for (const v of [0.12, -1.1, 1.1, Infinity, NaN, '0', false, null]) assert.equal(accepts(field, v), false)
})

test('decimal steps still work when the minimum is large compared to the step', () => {
  for (const [base, scale] of [[1_000_000_000, 1_000], [100_100_000, 1e8], [-100_100_000, 1e8]]) {
    const field: Setting = { kind: 'number', label: 'Offset', id: 'offset', min: base / scale,
      max: (base + 1000) / scale, step: 1 / scale, default: (base + 1) / scale }
    const game = definition()
    game.settings = [field]
    assert.equal(validateGame(game), game)
    for (let i = 0; i <= 1000; i++) {
      const value = (base + i) / scale
      assert.ok(validSettings([field], { offset: value }), String(value))
      assert.equal(accepts(field, (base + i + 0.5) / scale), false)
    }
  }
})

test('a rounded JavaScript step can be the only way to express a legal offset', () => {
  const field = { kind: 'number' as const, label: 'Offset', id: 'offset', min: 100_000_000,
    max: 100000000.00000015, step: 1.5e-8, default: 100_000_000 }
  const points = Array.from({ length: 11 }, (_, i) => field.min + i * field.step)
  assert.equal(new Set(points).size, points.length)
  for (const point of points) {
    assert.equal(accepts(field, point), true, String(point))
  }
  assert.equal(accepts({ ...field, step: 3e-8 }, points[1]), false)
})

test('malformed numeric bounds and steps are refused before any conversion', () => {
  const field = { kind: 'number' as const, label: 'Gain', id: 'gain', min: 0, max: 1, step: 0.1, default: 0 }
  for (const part of ['min', 'max', 'step']) {
    for (const bad of [false, null, '1', NaN, Infinity, -Infinity, undefined]) {
      assert.equal(accepts({ ...field, [part]: bad }, 0.25), false)
      assert.equal(accepts({ ...field, [part]: bad }, 0), false)
    }
  }
  for (const step of [0, -0.5]) assert.equal(accepts({ ...field, step }, 0), false)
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

test('the first release is a day that exists', () => {
  const game = definition()
  for (const released of ['2026-02-28', '2028-02-29']) assert.equal(validateGame({ ...game, released }).released, released)
  for (const released of ['2026-02-29', '2026-02-31', '2026-04-31', '2026-13-01', '26-01-01']) assert.throws(() => validateGame({ ...game, released }), /released/)
})

test('an action that lasts takes no wheel, and one that needs a press does', () => {
  const press: Setting = { id: 'next', label: 'Next', kind: 'key', default: 'WheelUp' }
  const hold: Setting = { ...press, default: 'KeyW', hold: true }
  for (const code of ['WheelUp', 'WheelDown']) {
    assert.ok(accepts(press, code))
    assert.ok(!accepts(hold, code))
  }
  for (const code of ['KeyR', 'Mouse4']) assert.ok(accepts(hold, code))
  const game = definition()
  game.localSettings = [{ ...hold, default: 'WheelUp' }]
  assert.throws(() => validateGame(game), /Invalid default/)
})

test('a local setting can say what it means in every game, once per game', () => {
  const game = definition()
  const shared: Setting[] = [
    { id: 'walk', label: 'Walk', kind: 'key', default: 'KeyW', shared: 'forward' },
    { id: 'sens', label: 'Sensitivity', kind: 'number', default: 1, min: 0.1, max: 10, step: 0.1, shared: 'sensitivity' },
    { id: 'flip', label: 'Invert', kind: 'toggle', default: false, shared: 'invertY' }
  ]
  assert.ok(validateGame({ ...game, controls: 'shooter', localSettings: shared }))
  assert.throws(() => validateGame({ ...game, controls: 'puzzle' }), /controls/)
  assert.throws(() => validateGame({ ...game, localSettings: [...shared, { ...shared[0], id: 'run', default: 'KeyR' }] }), /Duplicate shared setting/)
  assert.throws(() => validateGame({ ...game, localSettings: [{ ...shared[0], shared: 'sensitivity' }] }), /shared/)
  const schema = JSON.parse(readFileSync(new URL('../../sdk/game.schema.json', import.meta.url), 'utf8'))
  const editor = new Ajv2020().compile(schema)
  assert.ok(editor({ ...game, controls: 'shooter', localSettings: shared }))
  const map = game.maps[0]
  map.modeName = 'Relay'
  map.modes = [{ id: 'pairs', name: 'Team taps', description: 'Score together.', format: 'Two teams',
    teams: game.maps[1].teams, settings: [] }]
  assert.ok(editor(game))
  assert.equal(validateGame(game), game)
  for (const fields of [game.settings, game.playerSettings, map.settings, map.modes[0].settings]) {
    for (const setting of shared.slice(1)) {
      fields.push(setting)
      assert.equal(editor(game), false)
      assert.throws(() => validateGame(game), /\/shared belongs to a local setting/)
      fields.pop()
    }
  }
})

test('a guide names only keys the player has', () => {
  const game = definition()
  const guide = (key: string) => [{ title: 'Scoring', entries: [{ name: 'Tap', text: 'One point.', image: 'tap.webp', uses: [{ key, text: 'Scores.' }] }] }]
  game.maps[1].practice = true
  assert.throws(() => validateGame({ ...game, maps: [{ ...game.maps[1], minPlayers: 2 }] }), /practice/)
  game.guide = guide('tap')
  game.maps[0].guide = guide('lean')
  assert.equal(validateGame(game), game)
  for (const key of ['volume', 'badge', 'missing']) {
    assert.throws(() => validateGame({ ...game, guide: guide(key) }), (error: unknown) =>
      error instanceof ManifestError && error.pointer === '/guide/0/entries/0/uses/0/key')
  }
  game.maps[0].guide = guide('volume')
  assert.throws(() => validateGame(game), /\/maps\/0\/guide/)
  for (const invalid of [[], [{ title: 'Empty' }], [{ title: 'Markup', text: 'Two\nlines' }],
    [{ title: 'Away', entries: [{ name: 'A', text: 'B', image: 'https://other.invalid/a.webp' }] }]]) {
    assert.throws(() => validateGame({ ...game, guide: invalid }), /guide/)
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

test('setting diagnostics follow the declared kind without changing which shapes the editor accepts', () => {
  const schema = JSON.parse(readFileSync(new URL('../../sdk/game.schema.json', import.meta.url), 'utf8'))
  const editor = new Ajv2020().compile(schema)
  const { localSettings, playerSettings, settings } = definition()
  for (const field of [...settings, ...playerSettings, ...localSettings]) {
    for (const group of ['settings', 'playerSettings', 'localSettings', 'map'] as const) {
      for (const change of [{}, { kind: 'unknown' }, { kind: undefined }, { default: null }, { extra: 1 }]) {
        const game = definition()
        const fields = group === 'map' ? game.maps[0].settings : game[group]
        fields.splice(0, fields.length, Object.assign({ ...field }, change))
        if (editor(game)) assert.equal(validateGame(game), game)
        else assert.throws(() => validateGame(game), ManifestError)
      }
    }
  }
})

test('the first diagnostic points to the broken setting or the second use of an ID', () => {
  function reject(change: (game: GameDefinition) => void, pointer: string, reason: RegExp) {
    const game = definition()
    change(game)
    assert.throws(() => validateGame(game), (err: unknown) => {
      assert.ok(err instanceof ManifestError)
      assert.equal(err.pointer, pointer)
      assert.match(err.message, reason)
      return true
    })
  }
  reject(g => { g.localSettings[0].default = 123 }, '/localSettings/0/default', /string/)
  reject(g => { g.localSettings[1].default = 1.3 }, '/localSettings/1/default', /Invalid default/)
  reject(g => { g.playerSettings = [g.localSettings[0]] }, '/playerSettings/0/kind', /toggle, choice, number$/)
  reject(g => { Object.assign(g.localSettings[0], { kind: 'press' }) }, '/localSettings/0/kind', /number, key$/)
  reject(g => { Object.assign(g.maps[0].settings[0], { stepp: 1 }) }, '/maps/0/settings/0', /"stepp"/)
  reject(g => {
    const field = g.playerSettings[0]
    assert.equal(field.kind, 'choice')
    field.options[0].label = '\u0001'
  }, '/playerSettings/0/options/0/label', /pattern/)
  reject(g => { g.maps[1].id = g.maps[0].id }, '/maps/1/id', /Duplicate map ID/)
  reject(g => { g.maps[1].stats = g.stats }, '/maps/1/stats/0/id', /Duplicate stat ID/)
  reject(g => { g.localSettings.push({ ...g.localSettings[0], id: 'alternate' }) },
    '/localSettings/4/default', /Duplicate key binding/)
})

test('a game can say what players look for, and nothing that means nothing', () => {
  const reject = (change: object, where = {}) => {
    const game = definition()
    Object.assign(game, change)
    Object.assign(game.maps[0], where)
    assert.throws(() => validateGame(game), ManifestError, JSON.stringify([change, where]))
  }
  const game = Object.assign(definition(), { tags: ['Co-op', 'Turn-based', 'Café'], platforms: ['windows', 'ios'], minutes: [5, 10], developer: 'Lantern Row', released: '2026-12-31' })
  Object.assign(game.maps[0], { minutes: [5, 5] })
  assert.equal(validateGame(game), game)
  for (const tags of [[], ['Fast', 'Fast'], [' Fast'], ['x'.repeat(25)], ['<b>']]) reject({ tags })
  for (const platforms of [[], ['amiga'], ['linux', 'linux']]) reject({ platforms })
  for (const minutes of [[5], [0, 5], [10, 5], [1, 601], [1.5, 2], 5]) { reject({ minutes }); reject({}, { minutes }) }
  for (const released of ['2026', '2026-13-01', '31-12-2026']) reject({ released })
})
