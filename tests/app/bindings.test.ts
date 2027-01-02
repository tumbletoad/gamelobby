import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Game, Setting, Settings } from '../../sdk/index'
import { addsTo, apply, baseGroups, choiceFor, choose, clash, dpiOf, fullTurn, hold, kindsIn, markPlayer, mousePlace, nameOf, news, pairs, placeOf, restore, said, spread, stays, valuesOf, type Choices, type Held, type Swap } from '../../web/bindings'
import { loadProfile, type Profile } from '../../web/profile'
import { entered, type NumberField } from '../../web/rules'
import { browser } from '../../web/store'
import { catalog } from './fixtures'

const key = (id: string, code: string, more: object = {}) => ({ id, label: id, kind: 'key', default: code, ...more }) as Setting
const fields = [key('go', 'KeyW', { shared: 'forward', hold: true }), key('hop', 'Space', { shared: 'jump' }), key('slide', 'KeyX', { shared: 'crouch' }), key('ram', 'KeyE'),
  { id: 'aim', label: 'aim', kind: 'number', default: 1, min: 0.5, max: 4, step: 0.25, shared: 'sensitivity' },
  { id: 'scope', label: 'scope', kind: 'number', default: 1, min: 0.1, max: 3, step: 0.01, shared: 'zoomSensitivity' },
  { id: 'view', label: 'view', kind: 'number', default: 100, min: 80, max: 120, step: 1, shared: 'fieldOfView' },
  { id: 'volume', label: 'volume', kind: 'number', default: 80, min: 0, max: 100, step: 5 }] as Setting[]
const made = (id: string, localSettings = fields, controls: Game['controls'] = 'shooter'): Game => ({ ...catalog.games[0]!, id, name: id, controls, localSettings })
const one = made('one'), two = made('two'), games = [one, two]
const shooter = placeOf('shooter')
const profile = (stored: Record<string, Settings> = {}): Profile =>
  ({ name: '', theme: 'system', fullscreen: true, ahead: 256, favorites: [], games: Object.fromEntries(Object.entries(stored).map(([id, local]) => [id, { local }])) })
const values = (of: Profile, game = one) => valuesOf(hold(game, of))
const set = (of: Profile, games: Game[], place: string, choices: Choices) => apply(of, choose(games, place, choices))
const met = (all: Held[], row: Held, before?: Settings) => clash(one, all, row, before)
const held = (of: Profile, id: string, game = one) => { const all = hold(game, of); return { all, one: all.find(({ field }) => field.id === id)! } }

test('a game gets its own choice first, then the one for its kind, then its default', () => {
  assert.equal(values(profile()).hop, 'Space')
  assert.equal(values(profile({ [shooter]: { jump: 'KeyJ' } })).hop, 'KeyJ')
  const both = profile({ [shooter]: { jump: 'KeyJ' }, one: { hop: 'KeyK' } })
  assert.deepEqual([values(both).hop, values(both, two).hop], ['KeyK', 'KeyJ'])
  assert.equal(values(profile({ [shooter]: { jump: 'KeyJ' } }), made('car', fields, 'racing')).hop, 'Space', 'another kind')
  assert.equal(values(profile({ [shooter]: { ram: 'KeyJ' } })).ram, 'KeyE', 'an action of its own has no kind')
})

test('a value that a field does not take makes way for the next one', () => {
  assert.equal(values(profile({ [shooter]: { forward: 'WheelUp' } })).go, 'KeyW', 'nobody can hold a wheel')
  assert.equal(values(profile({ [shooter]: { forward: 'KeyZ' }, one: { go: 'WheelUp' } })).go, 'KeyZ')
  const refused = (go: unknown) => hold(one, profile({ one: { go: go as string } })).find(({ field }) => field.id === 'go')!.refused
  assert.deepEqual([refused('WheelUp'), refused('KeyZ'), refused('Escape'), refused(null)], ['WheelUp', undefined, undefined, undefined], 'and only that is worth a word')
  assert.equal(values(profile({ [shooter]: { jump: 'Escape' }, one: { hop: 7 } })).hop, 'Space')
  const aim = (wish: unknown) => values(profile({ [shooter]: { sensitivity: wish as number } })).aim
  assert.deepEqual([aim(2.5), aim(1.6), aim(9), aim(0.1), aim('2'), aim(NaN)], [2.5, 1.5, 4, 0.5, 1, 1], 'a number goes to the nearest step')
  for (const broken of [null, 'x', { local: null }, { local: 'x' }]) assert.equal(valuesOf(hold(one, { games: { one: broken, [shooter]: broken } as unknown as Profile['games'] })).hop, 'Space')
})

test('only what the player chose is stored', () => {
  let now = set(profile(), games, 'one', { hop: 'KeyJ', volume: 55 })
  assert.deepEqual(now.games.one!.local, { hop: 'KeyJ', volume: 55 })
  now = set(now, games, 'one', { hop: null, volume: 80 })
  assert.deepEqual(now.games.one!.local, { hop: null, volume: null }, 'back to the default is a choice too, and names no value')
  now = set(set(now, games, shooter, { crouch: 'KeyC' }), games, 'one', { slide: 'KeyX' })
  assert.deepEqual([values(now).slide, values(now, two).slide], ['KeyX', 'KeyC'])
  const better = made('one', fields.map(field => field.id === 'ram' ? { ...field, default: 'KeyQ' } as Setting : field))
  assert.equal(values(now, better).ram, 'KeyQ', 'a better default arrives')
})

test('a profile of an earlier version keeps its values, and that version keeps ours', () => {
  const entries = new Map([['gamelobby.profile', JSON.stringify({ name: 'Noor', theme: 'dark', games: { one: { player: { suit: 'plain' }, local: { hop: 'KeyJ' } } } })]])
  const from = { ...browser, get: (name: string) => entries.get(name) ?? null }
  let now = loadProfile(from)
  assert.equal(values(now).hop, 'KeyJ')
  now = set(set(now, games, shooter, { jump: 'KeyK' }), games, mousePlace, { dpi: 800 })
  assert.deepEqual([values(now).hop, values(now, two).hop], ['KeyJ', 'KeyK'])
  // What that version does on a change: it takes the fields it knows and puts one value into one game.
  const { name, theme, fullscreen, games: all } = JSON.parse(JSON.stringify(now))
  const old = { ...all.one, local: { ...all.one.local, hop: 'KeyL' } }
  entries.set('gamelobby.profile', JSON.stringify({ name, theme, fullscreen, games: { ...all, one: old } }))
  const back = loadProfile(from)
  assert.deepEqual([values(back).hop, values(back, two).hop, dpiOf(back)], ['KeyL', 'KeyK', 800])
  assert.deepEqual(back.games.one!.player, { suit: 'plain' })
})

test('the choices of one game become those of its kind, and the game follows them', () => {
  const now = profile({ one: { hop: 'KeyJ', aim: 2.5, ram: 'KeyP', volume: 55, view: 110 }, two: { view: 90 }, [shooter]: { jump: 'KeyK', sensitivity: 2.5, crouch: 'KeyZ' } })
  const edits = spread(now, games, one), next = apply(now, edits)
  assert.deepEqual(edits[shooter], { jump: 'KeyJ', fieldOfView: 110 }, 'only what the kind does not have yet')
  assert.deepEqual(next.games[shooter]!.local, { jump: 'KeyJ', sensitivity: 2.5, fieldOfView: 110, crouch: 'KeyZ' })
  assert.deepEqual(next.games.one!.local, { hop: null, view: null, aim: 2.5, ram: 'KeyP', volume: 55 }, 'what did not go along stays, also where it comes to the same')
  assert.deepEqual(values(next), values(now), 'nothing changes in the game itself')
  assert.deepEqual([values(next, two).hop, values(next, two).view], ['KeyJ', 90], 'another game follows, except where it chose')
  assert.deepEqual(spread(next, games, one), {})
})

test('a choice that its kind cannot take stays with the game', () => {
  const free = made('free', fields.map(field => field.id === 'go' ? key('go', 'KeyW', { shared: 'forward' }) : field.id === 'aim' ? { ...field, max: 20 } as Setting : field))
  const now = profile({ free: { go: 'WheelUp', aim: 15, hop: 'KeyJ' } }), all = [one, free]
  const next = apply(now, spread(now, all, free))
  assert.deepEqual([next.games[shooter]!.local, next.games.free!.local], [{ jump: 'KeyJ' }, { go: 'WheelUp', aim: 15, hop: null }])
  const { controls, ...plain } = made('plain')
  assert.deepEqual(spread(profile({ plain: { hop: 'KeyJ' } }), [plain], plain), {}, 'no kind to give it to')
})

test('only what goes along leaves the game, and what does not is named with who cannot use it', () => {
  const free = made('free', fields.map(field => field.id === 'aim' ? { ...field, max: 20 } as Setting : field)), holds = made('holds', fields.map(field => field.id === 'hop' ? { ...field, hold: true } as Setting : field))
  const now = profile({ free: { hop: 'WheelUp', aim: 2, slide: 'KeyC' }, [shooter]: { crouch: 'KeyC' } }), all = [free, holds]
  const next = apply(now, spread(now, all, free))
  assert.deepEqual([next.games[shooter]!.local, next.games.free!.local], [{ crouch: 'KeyC', sensitivity: 2 }, { hop: 'WheelUp', slide: 'KeyC', aim: null }])
  const left = (of: Profile, games = all) => stays(of, games, free).map(({ one, games }) => [one.field.id, games])
  assert.deepEqual(left(now), [['hop', ['holds']]])
  assert.deepEqual(left(now, [free, two]), [])
  assert.deepEqual(left(profile({ free: { aim: 15 } })), [['aim', []]], 'outside what a kind can have')
})

test('the base offers what its games have, and the habits of its kind', () => {
  const groups = baseGroups(games, 'shooter')
  assert.deepEqual(groups.map(({ group, fields }) => [group, fields.map(({ id }) => id)]), [['Mouse', ['sensitivity', 'zoomSensitivity', 'fieldOfView']], ['Movement', ['forward', 'jump', 'crouch']]])
  const [forward, jump] = groups[1]!.fields
  assert.deepEqual([forward, jump].map(field => field?.kind === 'key' && [field.default, !!field.hold]), [['KeyW', true], ['Space', false]])
  assert.deepEqual(kindsIn([one, made('car', fields, 'racing'), made('plain', [key('ram', 'KeyE')], 'sports')]), ['shooter', 'racing'])
  assert.equal(baseGroups([made('car', fields, 'racing')], 'racing')[1]!.fields[0]!.label, 'Accelerate')
  assert.equal(baseGroups([made('hop', fields, 'platformer')], 'platformer')[1]!.fields[0]!.default, 'ArrowUp')
})

test('a shared control has the name of its kind first, and behind it what the game says', () => {
  const called = (label: string, more: object, controls: Game['controls'] = 'shooter') => {
    const field = key('x', 'KeyX', { label, ...more })
    return said(nameOf(made('one', [field, ...fields], controls), field))
  }
  assert.equal(called('Riveter', { shared: 'weapon1' }), 'Weapon 1 (Riveter)')
  assert.equal(called('Slide', { shared: 'crouch' }), 'Crouch (Slide)')
  for (const same of ['Fire', 'fire', ' FIRE ']) assert.equal(called(same, { shared: 'fire' }), 'Fire', 'the same word appears once')
  assert.equal(called('Gas', { shared: 'forward' }, 'racing'), 'Accelerate (Gas)', 'the name of its kind')
  assert.equal(called('Mark a spot', {}), 'Mark a spot', 'only this game has it')
  assert.equal(said(nameOf({ ...one, controls: undefined }, fields[1]!)), 'hop', 'a game without a kind has nothing to share')
  assert.deepEqual(['Jump.', 'Hold to keep jumping.'].map(text => addsTo('Jump (Hop)', text)), [false, true])
})

test('games with a name of their own for an action share one line, under the name of their kind', () => {
  const other = made('other', fields.map(field => field.id === 'slide' ? { ...field, label: 'Duck' } as Setting : field))
  const label = (games: Game[]) => news(games, 'shooter', 'jump', 'KeyX', profile({ [shooter]: { jump: 'KeyX' } })).clashes.map(({ label, games }) => [label, games])
  assert.deepEqual(label([one, two]), [['Crouch (slide)', ['one', 'two']]])
  assert.deepEqual(label([one, other]), [['Crouch', ['one', 'other']]])
})

test('the same word for two different actions makes two offers', () => {
  const named = (id: string, as: string) => made(id, [fields[1]!, key('slide', 'ShiftLeft', { label: 'Slide', shared: as })])
  const all = [named('a', 'crouch'), named('b', 'sprint')], now = profile({ [shooter]: { jump: 'ShiftLeft' } })
  const { clashes } = news(all, 'shooter', 'jump', 'ShiftLeft', now)
  assert.deepEqual(clashes.map(({ label, games, swaps }) => [label, games, swaps.map(({ place, id }) => [place, id])]),
    [['Crouch (Slide)', ['a'], [[shooter, 'crouch']]], ['Sprint (Slide)', ['b'], [[shooter, 'sprint']]]])
  // The same action, but the kind can solve it only for the one that follows.
  const same = [named('a', 'crouch'), named('b', 'crouch')], own = profile({ [shooter]: { jump: 'ShiftLeft' }, b: { slide: 'ShiftLeft' } })
  assert.deepEqual(news(same, 'shooter', 'jump', 'ShiftLeft', own).clashes.map(({ games, swaps }) => [games, swaps.map(({ place }) => place)]), [[['a'], [shooter]], [['b'], ['b']]])
})

test('an action with a comma in its name is not two actions', () => {
  // No key is free, so there is no offer that tells them apart.
  const rest = [fields[1]!, key('duck', 'Space')], comma = made('comma', [...rest, key('both', 'KeyJ', { label: 'Dash,fire' })]), apart = made('apart', [...rest, key('dash', 'KeyJ', { label: 'Dash' }), key('fire', 'KeyJ', { label: 'Fire', shared: 'fire' })])
  for (const all of [[comma, apart], [apart, comma]]) assert.deepEqual(
    news(all, 'shooter', 'jump', 'KeyJ', profile({ [shooter]: { jump: 'KeyJ' } })).clashes.map(({ label }) => label).sort(), ['Dash and Fire', 'Dash,fire'])
})

const swapped = (of: Profile, { place, id, key }: Swap) => set(of, games, place, { [id]: key })

test('two actions on one key show on both rows, and one press parts them', () => {
  const before = profile({ one: { hop: 'KeyJ' } }), now = set(before, games, 'one', { hop: 'KeyE' })
  const offers = ['hop', 'ram'].map(id => { const { all, one: row } = held(now, id); return met(all, row, values(before)) })
  assert.deepEqual(offers.map(({ others }) => others.map(({ field }) => field.id)), [['ram'], ['hop']])
  assert.deepEqual(offers[0]!.swap, { place: 'one', id: 'ram', name: { name: 'ram' }, key: 'KeyJ' }, 'the key that became free')
  assert.deepEqual(offers[1]!.swap, offers[0]!.swap)
  const after = values(swapped(now, offers[0]!.swap!))
  assert.deepEqual([after.hop, after.ram], ['KeyE', 'KeyJ'])
  const { all, one: row } = held(now, 'hop')
  assert.equal(met(all, row).swap!.key, 'Space', 'after a restart, the default of the one that moved')
  assert.deepEqual(met(all, held(now, 'aim').one), { others: [] })
})

test('a swap never makes another conflict or gives a wheel to an action that lasts', () => {
  const taken = profile({ one: { hop: 'KeyE', slide: 'Space' } }), { all, one: row } = held(taken, 'hop')
  assert.equal(met(all, row).swap, undefined, 'the free keys are in use')
  const wheel = profile({ one: { hop: 'WheelUp' } }), now = set(wheel, games, 'one', { hop: 'KeyW' }), next = held(now, 'hop')
  assert.equal(met(next.all, next.one, values(wheel)).swap!.key, 'Space')
})

test('a base that meets another action says so for every game, and solves it where it began', () => {
  const now = profile({ [shooter]: { jump: 'KeyE' } })
  const told = news(games, 'shooter', 'jump', 'KeyE', now)
  assert.deepEqual(told.differ, [])
  assert.deepEqual(told.clashes, [{ actions: '["/ram"]', label: 'ram', games: ['one', 'two'], swaps: ['one', 'two'].map(place => ({ place, id: 'ram', name: { name: 'ram' }, key: 'Space' })) }])
  const both = profile({ [shooter]: { jump: 'KeyX' } }), [shared] = news(games, 'shooter', 'crouch', 'KeyC', both).clashes
  assert.deepEqual(shared!.swaps, [{ place: shooter, id: 'crouch', name: { name: 'Crouch', also: 'slide' }, key: 'Space', shared: 'crouch' }], 'both follow the kind')
  assert.deepEqual(valuesOf(hold(two, swapped(both, shared!.swaps[0]!))).slide, 'Space')
  const own = profile({ [shooter]: { jump: 'KeyE' }, one: { hop: 'KeyP' } })
  assert.deepEqual(news([one], 'shooter', 'jump', 'KeyE', own).clashes, [])
  assert.equal(news([one], 'shooter', 'jump', 'KeyE', own).differ[0]!.held.value, 'KeyP')
})

test('a choice means what the player saw, whatever another window stored meanwhile', () => {
  const elsewhere = profile({ [shooter]: { sensitivity: 2.5 } })
  const both = (of: Profile, choices: Choices) => [of, elsewhere].map(now => apply(now, choose(games, 'one', choices)))
  const [shown, stored] = both(profile(), { aim: 2.5 })
  assert.deepEqual([shown!.games.one!.local, stored!.games.one!.local], [{ aim: 2.5 }, { aim: 2.5 }])
  assert.equal(values(set(stored!, games, shooter, { sensitivity: 3 })).aim, 2.5, 'it stays an exception when the base moves on')
})

test('a swap for a kind never makes a new conflict in another of its games', () => {
  const orbit = made('orbit', [...fields.filter(({ id }) => id !== 'ram'), key('boost', 'Space')])
  const now = profile({ [shooter]: { jump: 'KeyX' }, orbit: { hop: 'KeyO' } })
  const offer = (all: Game[]) => news(all, 'shooter', 'jump', 'KeyX', now).clashes.map(({ games, swaps }) => [games, swaps])
  const swap = { name: { name: 'Crouch', also: 'slide' }, key: 'Space', shared: 'crouch' }
  assert.deepEqual(offer(games), [[['one', 'two'], [{ place: shooter, id: 'crouch', ...swap }]]])
  assert.deepEqual(offer([one, orbit]), [[['one'], [{ place: 'one', id: 'slide', ...swap }]]], 'for this game alone')
  const after = set(now, [one, orbit], 'one', { slide: 'Space' })
  assert.deepEqual([values(after).slide, values(after, orbit).slide], ['Space', 'KeyX'])
  // A game that follows with the same action is as good as the first, but one that cannot take the key is not.
  const holds = made('holds', fields.map(field => field.id === 'slide' ? { ...field, hold: true } as Setting : field))
  const wheel = profile({ [shooter]: { jump: 'WheelUp' } }), moved = set(wheel, [one, holds], shooter, { jump: 'KeyX' })
  const swapFor = (games: Game[]) => news(games, 'shooter', 'jump', 'KeyX', moved, { one: values(wheel) }).clashes[0]!.swaps[0]!
  assert.deepEqual([swapFor([one]), swapFor([one, holds])].map(({ place, key }) => [place, key]), [[shooter, 'WheelUp'], ['one', 'WheelUp']])
})

test('a repair in one game never changes another one', () => {
  const now = profile({ [shooter]: { jump: 'KeyX' } }), { all, one: row } = held(now, 'hop'), { swap } = met(all, row)
  assert.deepEqual([swap!.place, swap!.id, swap!.key], ['one', 'slide', 'Space'], 'also when both keys came with the kind')
  const after = swapped(now, swap!)
  assert.deepEqual([values(after).slide, values(after, two)], ['Space', values(now, two)])
  assert.equal(after.games[shooter], now.games[shooter])
  assert.equal(news(games, 'shooter', 'jump', 'KeyX', now).clashes[0]!.swaps[0]!.place, shooter, 'the page of the kind solves it for all')
})

test('a change for the kind tells of the conflict it makes in another game', () => {
  const plain = made('plain', fields.filter(({ id }) => id !== 'ram')), rest = [two]
  const now = set(profile(), [plain, two], shooter, { jump: 'KeyE' })
  assert.deepEqual(pairs(hold(plain, now)), [], 'nothing to see in the game itself')
  assert.deepEqual(news(rest, 'shooter', 'jump', 'KeyE', now).clashes.map(({ label, games }) => [label, games]), [['ram', ['two']]])
  const own = profile({ plain: { hop: 'KeyE' } }), then = apply(own, spread(own, [plain, two], plain))
  assert.deepEqual([pairs(hold(two, own)), pairs(hold(two, then))], [[], ['hop/ram']], 'giving the keys of one game to all can do the same')
  // One conflict goes and another comes, so their number tells nothing.
  const swap = profile({ [shooter]: { jump: 'KeyE' }, plain: { hop: 'KeyX' } }), after = apply(swap, spread(swap, [plain, two], plain))
  assert.deepEqual([pairs(hold(two, swap)), pairs(hold(two, after))], [['hop/ram'], ['hop/slide']])
})

test('a shared key that goes back to its default tells of the conflict that makes', () => {
  const now = profile({ [shooter]: { jump: 'KeyJ' }, two: { ram: 'Space' } })
  assert.deepEqual(news(games, 'shooter', 'jump', 'KeyJ', now).clashes, [])
  const reset = set(now, games, shooter, { jump: null })
  for (const from of [games, [two]]) assert.deepEqual(news(from, 'shooter', 'jump', 'Space', reset).clashes.map(({ label, games }) => [label, games]), [['ram', ['two']]], 'on the page of the kind and of the other game')
  const twice = made('twice', fields.map(field => field.id === 'ram' ? { ...field, default: 'Space' } as Setting : field))
  assert.deepEqual(news([twice], 'shooter', 'jump', 'Space', profile()).clashes, [], 'a game may begin with two actions on one key')
})

test('a damaged number for a kind counts nowhere', () => {
  for (const sensitivity of [999, -1, 1.234567, '2' as unknown as number]) {
    const now = profile({ [shooter]: { sensitivity } }), { one: row } = held(now, 'aim')
    assert.deepEqual([choiceFor(now, 'shooter', 'sensitivity'), row.value, row.based], [undefined, 1, false])
  }
})

test('a typed value is a choice, also when it is the one that showed', () => {
  const aim = fields.find(({ id }) => id === 'aim') as NumberField
  const steps = (text: string | null, by = 0, elsewhere = true) => entered(aim, 1, text, by, elsewhere)
  assert.deepEqual([steps('1'), steps(' 1,0 '), steps('1', 0, false)], [1, 1, undefined])
  assert.deepEqual([steps(null), steps(''), steps('x')], [undefined, undefined, undefined], 'who only looked chose nothing')
  assert.deepEqual([steps('2'), steps('9'), steps(null, 1), steps('2', -1)], [2, 4, 1.25, 1.75])
  const now = set(profile({ [shooter]: { sensitivity: 2 } }), games, 'one', { aim: 2, hop: 'Space' })
  assert.deepEqual(now.games.one!.local, { aim: 2, hop: 'Space' })
  assert.equal(values(set(now, games, shooter, { sensitivity: 3 })).aim, 2)
  assert.deepEqual(set(now, games, 'one', { aim: null, hop: null }).games.one!.local, { aim: null, hop: null }, 'the way back')
})

test('a choice for a kind stays in view when a new game cannot use it', () => {
  const now = profile({ [shooter]: { jump: 'WheelUp', crouch: 'Escape' } }), holds = made('holds', fields.map(field => field.id === 'hop' ? { ...field, hold: true, default: 'KeyL' } as Setting : field))
  const [jump, crouch] = baseGroups([one, holds], 'shooter')[1]!.fields.slice(1)
  assert.deepEqual([choiceFor(now, 'shooter', jump!.id), choiceFor(now, 'shooter', crouch!.id)], ['WheelUp', undefined])
  const { differ } = news([one, holds], 'shooter', 'jump', 'WheelUp', now)
  assert.deepEqual(differ.map(({ game, held }) => [game, held.value, held.own]), [['holds', 'KeyL', false]])
})

const like = (id: string, as: string, more: object = {}) => ({ ...fields.find(field => field.id === id)!, id: as, ...more }) as Setting
const arena = made('arena', [...fields.filter(({ id }) => !['aim', 'scope', 'view'].includes(id)), like('aim', 'sensitivity', { default: 1.25, min: 0.1, max: 10, step: 0.01 }), like('view', 'fov'), like('scope', 'zoomSensitivity')])
const old = [one, arena]
const aims = (of: Profile, known = true) => { const { sensitivity, zoomSensitivity } = values(markPlayer(of, known), arena); return [sensitivity, zoomSensitivity] }
test('the old zoom of Arena in percent becomes the same feeling in the new numbers', () => {
  const zoom = (local: Settings) => aims(profile({ arena: local }))[1]
  for (const [fov, wanted] of [[80, 0.91], [90, 0.88], [100, 0.85], [106, 0.82], [110, 0.81], [120, 0.76]]) {
    assert.equal(zoom({ fov: fov!, zoomSensitivity: 100 }), wanted, `at ${fov} degrees`)
    assert.equal(zoom({ fov: fov! }), wanted, 'who never touched it had 100')
  }
  assert.deepEqual([zoom({ zoomSensitivity: 20 }), zoom({ zoomSensitivity: 200 })], [0.17, 1.69])
  for (const broken of [900, 33, -5]) assert.equal(zoom({ zoomSensitivity: broken }), 0.85, 'Arena did not take it either, and used 100')
  assert.deepEqual(aims(profile({ arena: { sensitivity: 999, fov: 999 } })), [2, 0.85])
  for (const now of [0.1, 1, 3]) assert.equal(zoom({ zoomSensitivity: now }), now, 'a new number stays')
  const once = markPlayer(profile({ arena: { fov: 90, zoomSensitivity: 150 } }), true)
  assert.equal(markPlayer(once, true), once)
  assert.equal(once.games.arena!.local!.zoomSensitivity, 150, 'what they chose stays stored')
})

test('the old zoom counts for the field of view that the game gets', () => {
  for (const zoom of [{}, { zoomSensitivity: 100 }] as Settings[]) for (const [shared, own] of [[130, 120], [60, 80], [106, 106]]) {
    const wide = markPlayer(profile({ [shooter]: { fieldOfView: shared! }, arena: zoom }), true), direct = markPlayer(profile({ arena: { ...zoom, fov: own! } }), true)
    assert.deepEqual([values(wide, arena).fov, aims(wide)], [own, aims(direct)], `${shared} for every shooter`)
  }
  const steps = ['fov', 'zoomSensitivity'].map(id => ({ [id]: id === 'fov' ? 120 : 150 })), start = markPlayer(profile(), true)
  for (const order of [steps, [...steps].reverse()]) assert.deepEqual(aims(order.reduce((now, step) => set(now, old, 'arena', step), start)), [2, 1.14])
})

test('restoring defaults gives what Arena declares, whatever the old zoom came to', () => {
  const defaults = [1.25, 1, 100], all = (of: Profile) => [...aims(of), values(of, arena).fov]
  for (const fov of [undefined, 80, 90, 100, 106, 110, 120]) for (let percent = 15; percent <= 200; percent += 5) for (const kind of [{}, { zoomSensitivity: 1.5 }, { zoomSensitivity: 1, fieldOfView: 80, sensitivity: 3 }]) {
    // The first percentage is none at all.
    const now = markPlayer(profile({ [shooter]: kind as Settings, arena: { ...percent > 15 && { zoomSensitivity: percent }, ...fov && { fov } } }), true)
    const reset = set(now, old, 'arena', restore(arena, now)), says = JSON.stringify([fov, percent, kind])
    assert.deepEqual(all(reset), defaults, says)
    const other = set(reset, old, 'arena', { fov: 120 })
    assert.deepEqual(aims(other), [1.25, 1], says)
  }
})

test('a zoom in percent is worked out, and entering what it came to is a choice', () => {
  const now = markPlayer(profile({ arena: { zoomSensitivity: 150 } }), true), row = held(now, 'zoomSensitivity', arena).one
  assert.deepEqual([row.value, row.own, row.derived], [1.27, true, true])
  const typed = entered(row.field as NumberField, 1.27, '1.27', 0, !row.own || row.derived)
  const chosen = set(now, old, 'arena', { zoomSensitivity: typed! })
  assert.deepEqual([aims(set(chosen, old, 'arena', { fov: 120 })), held(chosen, 'zoomSensitivity', arena).one.derived], [[2, 1.27], undefined])
})

test('a reset gives an old player the defaults that Arena declares', () => {
  const start = markPlayer(profile(), true), chosen = { sensitivity: 2.5, zoomSensitivity: 1.5 }, back = { sensitivity: null, zoomSensitivity: null }
  for (const place of [shooter, 'arena']) {
    const now = set(start, old, place, chosen)
    assert.deepEqual(aims(now), [2.5, 1.5])
    const reset = set(now, old, place, back)
    assert.deepEqual([aims(reset), reset.games[place]!.local], [[1.25, 1], back], place)
    assert.deepEqual(aims(set(now, old, place, { sensitivity: null })), [1.25, 1.5], 'one at a time')
    assert.deepEqual(aims(set(reset, old, shooter, { sensitivity: 1.6 })), [1.6, 1], 'and it follows the next choice for every shooter')
  }
  assert.equal(held(set(start, old, 'arena', chosen), 'sensitivity', arena).one.follows, 1.25, 'the button says so')
})

test('whoever was here before keeps the aim of Arena, also where they never touched it', () => {
  assert.deepEqual(aims({ ...profile(), name: 'Noor' }), [2, 0.85], 'only a name')
  assert.deepEqual(aims(profile({ arena: { volume: 50 } })), [2, 0.85])
  assert.deepEqual(aims({ ...profile(), games: { arena: { player: { suit: 'plain' } } } }), [2, 0.85], 'only what others see')
  assert.deepEqual(aims(profile({ arena: { zoomSensitivity: 150 } })), [2, 1.27])
  assert.deepEqual(aims(profile({ arena: { sensitivity: 3.1 } })), [3.1, 0.85])
  const kept = markPlayer(profile(), true)
  assert.deepEqual(kept.games, { arena: { aim: 'old' } }, 'nobody chose it, so it is no choice')
  assert.deepEqual([held(kept, 'sensitivity', arena).one.own, spread(kept, [...old, two], arena)], [false, {}])
  assert.deepEqual(aims(set(kept, old, shooter, { sensitivity: 1.6 })), [1.6, 0.85], 'a choice for every shooter counts')
  const reset = set(kept, old, 'arena', { sensitivity: 1.25, zoomSensitivity: 1 })
  assert.deepEqual(aims(reset), [1.25, 1], 'the defaults of today are a choice they can make')
})

test('a new player gets the new defaults, also when they come back', () => {
  const fresh = markPlayer(profile(), false)
  assert.deepEqual(fresh.games, { arena: { aim: 'new' } })
  assert.deepEqual(aims(set(fresh, old, 'arena', { volume: 50 })), [1.25, 1])
})

test('only the mark is settled before Arena changes, and no other game gets an aim it never had', () => {
  const now = profile({ one: { volume: 50 }, two: { scope: 100 } })
  const { arena: settled, ...rest } = markPlayer(now, true).games
  assert.deepEqual(rest, now.games)
  const before = made('arena', arena.localSettings.map(field => field.id === 'zoomSensitivity' ? { ...field, shared: undefined, default: 100, min: 20, max: 200, step: 5 } as Setting : field))
  const early = markPlayer(profile({ arena: { zoomSensitivity: 150 } }), true)
  assert.deepEqual([early.games.arena, values(early, before).sensitivity, values(early, before).zoomSensitivity], [{ aim: 'old', local: { zoomSensitivity: 150 } }, 1.25, 150])
  assert.deepEqual(aims(early), [2, 1.27])
})

test('sensitivity counts as in Counter-Strike', () => {
  assert.equal(fullTurn(1.25, 800).toFixed(1), '41.6')
  assert.equal(fullTurn(2.5, 400).toFixed(1), '41.6')
  const dpi = (dpi: number) => dpiOf(profile({ [mousePlace]: { dpi } }))
  assert.deepEqual([dpi(800), dpi(0), dpi(800.5), dpi(1e9)], [800, undefined, undefined, undefined])
})
