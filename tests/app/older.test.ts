import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createSaved } from '../../desktop/src/saved'
import { takeOlder } from '../../web/older'
import type { Game, Setting, Value } from '../../sdk/index'
import { apply, hold, markPlayer, placeOf, restore, valuesOf } from '../../web/bindings'
import { changed, found, loadProfile, type Profile } from '../../web/profile'
import { newest, stored } from '../../web/rounds'
import { appStore, type Changes, type Store } from '../../web/store'

/** The app's real file with a browser storage for each port, and a page that opens on one of them. */
function computer(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'gamelobby-older-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const ports = new Map<number, Map<string, string>>()
  const at = (port: number) => ports.get(port) ?? ports.set(port, new Map()).get(port)!
  return {
    at, folder,
    start(port: number, games = [arena]) {
      const saved = createSaved(folder, async () => { for (const entries of ports.values()) entries.clear() })
      const app = appStore({ ...saved, write: (changes, older) => saved.write(changes, older) })
      const entries = at(port)
      const from: Store = {
        get: key => entries.get(key) ?? null, keys: () => [...entries.keys()], history: () => !entries.has('gamelobby.history-off'), keepHistory() {},
        change(changes: Changes) { for (const [key, text] of Object.entries(changes)) text === null ? entries.delete(key) : entries.set(key, text) }
      }
      const notice = takeOlder(games, app, from)
      return { app, notice, rounds: newest(stored(app)).map(({ round }) => round.at), profile: loadProfile(app) }
    }
  }
}
const played = (at: number) => [`gamelobby.round.${at}.a`, JSON.stringify({ at, game: 'Arena', map: 'Sluice', outcome: 'won', score: 1, stats: [] })] as const
const profile = (patch: object) => ['gamelobby.profile', JSON.stringify({ name: '', theme: 'system', fullscreen: true, games: {}, ...patch })] as const
const keys = { arena: { local: { jump: 'KeyJ' } } }

test('an opt-out under one port and rounds under another end with the history off', t => {
  const pc = computer(t)
  for (const [key, text] of [profile({ name: 'Noor', games: keys }), played(1), played(2)]) pc.at(4200).set(key, text)
  pc.at(4202).set('gamelobby.history-off', '1')
  const first = pc.start(4200)
  assert.deepEqual([first.profile.name, first.profile.games, first.rounds, first.app.history(), first.notice], ['Noor', { arena: { ...keys.arena, aim: 'old' } }, [2, 1], false, true])
  assert.equal(pc.at(4200).size, 0)
  assert.equal(pc.at(4202).size, 1, 'nobody touches another port')
  // The newer choice stands, whatever an old port still says.
  first.app.keepHistory(true)
  const second = pc.start(4202)
  assert.deepEqual([second.app.history(), second.notice, second.rounds, second.profile.name], [true, false, [2, 1], 'Noor'])
  second.app.keepHistory(false)
  for (const port of [4200, 4203, 51234]) assert.equal(pc.start(port).app.history(), false)
})

test('brings two old ports together without losing a setting', t => {
  const pc = computer(t)
  for (const [key, text] of [profile({ name: 'Noor', theme: 'dark', games: keys }), ...Array.from({ length: 40 }, (_, n) => played(n))]) pc.at(4200).set(key, text)
  for (const [key, text] of [profile({ games: { tag: { local: { jump: 'KeyT' } } } }), ...Array.from({ length: 40 }, (_, n) => played(100 + n)), ['gamelobby.round./bad', '{}'], ['other', 'x']]) pc.at(4202).set(key!, text!)
  assert.equal(pc.start(4202).rounds.length, 40)
  assert.deepEqual([...pc.at(4202).keys()], ['other'])
  const { rounds, profile: own } = pc.start(4200)
  assert.deepEqual([rounds.length, rounds[0], rounds.at(-1)], [50, 139, 30])
  assert.deepEqual([own.name, own.theme, own.games], ['Noor', 'dark', { arena: { ...keys.arena, aim: 'old' }, tag: { local: { jump: 'KeyT' } } }])
})

test('brings along a theme that only a newer version knows, under its own name', t => {
  const pc = computer(t)
  pc.at(4200).set('gamelobby.profile', '{"theme":"sepia"}')
  const { app } = pc.start(4200)
  assert.deepEqual(JSON.parse(app.get('gamelobby.profile')!), { theme: 'sepia', games: { arena: { aim: 'old' } } })
})

const number = { kind: 'number', min: 0.1, step: 0.01 } as const
const arena = { id: 'arena', name: 'Arena', controls: 'shooter', localSettings: [{ ...number, id: 'sensitivity', label: 'Mouse', default: 1.25, max: 10, shared: 'sensitivity' },
  { ...number, id: 'zoomSensitivity', label: 'Zoom', default: 1, max: 3, shared: 'zoomSensitivity' },
  { id: 'fov', label: 'View', kind: 'number', default: 100, min: 80, max: 120, step: 1, shared: 'fieldOfView' }, { id: 'jump', label: 'Jump', kind: 'key', default: 'Space', shared: 'jump' }] as Setting[] } as Game
/** A start of the app on a port, up to what it stores about Arena. */
function opened(pc: ReturnType<typeof computer>, port: number) {
  const { app } = pc.start(port), known = found(app) !== 'nothing' || stored(app).some(({ round }) => round.game === 'Arena')
  app.change({ 'gamelobby.profile': changed(app, profile => markPlayer(profile, known)) })
  const { name, theme, fullscreen, favorites, games } = loadProfile(app), { sensitivity, zoomSensitivity } = valuesOf(hold(arena, { games }))
  return { look: [name, theme, fullscreen, favorites], aim: [sensitivity, zoomSensitivity] }
}
const orders = <T>(all: T[]): T[][] => all.length < 2 ? [all] : all.flatMap((one, at) => orders(all.filter((_, other) => other !== at)).map(rest => [one, ...rest]))

test('old profiles come together the same way in any order, also after a start without one', t => {
  const old = { named: [profile({ name: 'Noor' })], aimed: [profile({ theme: 'dark', favorites: [], games: { arena: { local: { sensitivity: 3.1, zoomSensitivity: 150 } } } })],
    looks: [profile({ fullscreen: false, favorites: ['arena'], games: { arena: { local: { fov: 120 } } } })], rounds: [played(1)] }
  for (const first of [[], [4100]]) for (const order of orders(Object.entries(old))) {
    const pc = computer(t), says = [...first.map(() => 'fresh'), ...order.map(([name]) => name)].join(', ')
    order.forEach(([, entries], at) => { for (const [key, text] of entries) pc.at(4200 + at).set(key, text) })
    for (const port of first) assert.deepEqual(opened(pc, port).aim, [1.25, 1])
    const last = order.map((_, at) => opened(pc, 4200 + at)).at(-1)!
    assert.deepEqual([last.look, last.aim], [['Noor', 'dark', false, ['arena']], [3.1, 1.14]], says)
    assert.ok(order.every((_, at) => !pc.at(4200 + at).size), says)
  }
})

test('what somebody reset or chose here wins over every older profile that comes later', t => {
  const older = { sensitivity: 2.5, zoomSensitivity: 125, jump: 'KeyK', fov: 110 }, shooter = placeOf('shooter')
  const after = (edit: (now: Profile) => Record<string, Record<string, Value | null>>, first = true) => {
    const pc = computer(t)
    if (first) pc.at(4200).set(...profile({ games: { arena: { local: { sensitivity: 3.1, jump: 'KeyJ' } } } }))
    opened(pc, 4200)
    const { app } = pc.start(4200)
    app.change({ 'gamelobby.profile': changed(app, now => apply(now, edit(now))) })
    pc.at(4202).set(...profile({ games: { arena: { local: older } } }))
    opened(pc, 4202)
    pc.at(4203).set(...played(1))
    opened(pc, 4203)
    const { sensitivity, zoomSensitivity, jump, fov } = valuesOf(hold(arena, loadProfile(app.older ? app : pc.start(4300).app)))
    return [sensitivity, zoomSensitivity, jump, fov]
  }
  for (const first of [true, false]) assert.deepEqual(after(now => ({ arena: restore(arena, now) }), first), [1.25, 1, 'Space', 100], 'all of Arena')
  assert.deepEqual(after(() => ({ arena: { jump: null } })), [3.1, 1.01, 'Space', 110], 'one key')
  const names = { sensitivity: null, zoomSensitivity: null, fieldOfView: null, jump: null }
  assert.deepEqual(after(() => ({ [shooter]: names }), false), [1.25, 1, 'Space', 100], 'every shooter')
  assert.deepEqual(after(() => ({ [shooter]: { ...names, jump: 'KeyP', sensitivity: 1.6 } }), false), [1.6, 1, 'KeyP', 100], 'a value for every shooter')
})

test('choices for Arena wait for an Arena that tells which of them are for every shooter', t => {
  const pc = computer(t), { app } = pc.start(4200)
  app.change({ 'gamelobby.profile': changed(app, now => apply(now, { [placeOf('shooter')]: { jump: 'KeyP', sensitivity: null } })) })
  pc.at(4202).set(...profile({ name: 'Noor', games: { arena: { local: { sensitivity: 2.5, jump: 'KeyK', fov: 110 } } } }))
  const { controls, ...before } = arena
  for (const games of [[], [before]]) assert.deepEqual([pc.start(4202, games).profile.name, pc.at(4202).size], ['', 1])
  opened(pc, 4202)
  const { sensitivity, jump, fov } = valuesOf(hold(arena, loadProfile(pc.start(4300).app)))
  assert.deepEqual([sensitivity, jump, fov, pc.at(4202).size], [1.25, 'KeyP', 110, 0])
})

test('whoever looked new is an old player after all, unless they chose', t => {
  for (const [key, text] of [profile({ name: 'Noor' }), played(1)]) {
    const pc = computer(t)
    assert.deepEqual(opened(pc, 4200).aim, [1.25, 1])
    pc.at(4202).set(key, text)
    assert.deepEqual(opened(pc, 4202).aim, [2, 0.85], key)
    const other = computer(t), { app } = other.start(4200)
    app.change({ 'gamelobby.profile': changed(app, profile => ({ ...markPlayer(profile, false), theme: 'light', games: { arena: { local: { sensitivity: 1.5 } } } })) })
    other.at(4202).set(key, text)
    other.at(4203).set(...profile({ theme: 'dark', games: { arena: { local: { sensitivity: 3.1 } } } }))
    opened(other, 4202)
    const { look, aim } = opened(other, 4203)
    assert.deepEqual([look[1], aim], ['light', [1.5, 0.85]], 'what somebody chose here stays')
  }
})

test('an old profile that nobody can read stays where it is, and tells once that somebody was here', t => {
  const pc = computer(t), broken = '{"name":"No'
  for (const [key, text] of [['gamelobby.profile', broken], played(1)] as const) pc.at(4200).set(key, text)
  assert.deepEqual([opened(pc, 4200).aim, [...pc.at(4200)]], [[2, 0.85], [['gamelobby.profile', broken]]])
  const again = pc.start(4200)
  assert.deepEqual([again.notice, again.rounds, pc.at(4200).size], [false, [1], 1])
})

test('a profile that the app cannot read is not written over', t => {
  const pc = computer(t)
  pc.start(4200).app.change({ 'gamelobby.profile': '{"name":"No' })
  pc.at(4202).set(...profile({ name: 'Noor' }))
  const { app } = pc.start(4202)
  assert.deepEqual([app.get('gamelobby.profile'), pc.at(4202).size], ['{"name":"No', 1])
})

test('merges settings one by one, and an interrupted start loses no round', t => {
  const pc = computer(t)
  const all = Array.from({ length: 50 }, (_, n) => played(n))
  const first = [profile({ games: { arena: { local: { jump: 'KeyJ', aim: 1 } } } }), ...all]
  for (const [key, text] of first) pc.at(4200).set(key, text)
  pc.start(4200)
  // The app had kept it all, but the page went away before it cleaned up here.
  for (const [key, text] of first) pc.at(4200).set(key, text)
  assert.equal(pc.start(4200).rounds.length, 50)
  pc.at(4202).set(...profile({ games: { arena: { local: { slide: 'KeyC', aim: 2 }, player: { color: 'red' } } } }))
  assert.deepEqual(pc.start(4202).profile.games, { arena: { local: { slide: 'KeyC', aim: 1, jump: 'KeyJ' }, player: { color: 'red' }, aim: 'old' } })
})

test('a clear reaches every port and nothing comes back', async t => {
  const pc = computer(t)
  for (const port of [4200, 4202]) pc.at(port).set(...played(port))
  const { app } = pc.start(4200)
  app.keepHistory(true)
  assert.equal(await app.clearHistory(), true)
  assert.deepEqual(stored(app), [])
  assert.equal(pc.at(4202).size, 0)
  for (const port of [4200, 4202]) assert.deepEqual(pc.start(port).rounds, [])
  assert.equal(pc.start(4200).app.history(), true, 'to clear is no choice about what comes next')
})

test('an older version that ran in between can be cleared, also when nothing could come along', async t => {
  for (const fault of ['none', 'too long', 'full disk']) {
    const pc = computer(t)
    pc.start(4200)
    pc.at(4202).set(...played(1))
    if (fault === 'too long') pc.at(4202).set(...profile({ games: { arena: { local: { note: 'x'.repeat(70_000) } } } }))
    const block = join(pc.folder, 'saved.json.new')
    if (fault === 'full disk') mkdirSync(join(block, 'x'), { recursive: true })
    const { app, rounds } = pc.start(4202)
    assert.deepEqual(rounds, fault === 'none' ? [1] : [], fault)
    if (fault === 'full disk') assert.equal(await app.clearHistory(), false)
    rmSync(block, { recursive: true, force: true })
    assert.equal(await app.clearHistory(), true)
    assert.deepEqual([pc.at(4202).size, pc.start(4202).rounds], [0, []])
  }
})

test('without an answer the page keeps what it knew', async () => {
  const known = { entries: { 'gamelobby.profile': '{}' }, history: false, older: false, trouble: false }
  const [round, text] = played(1), before = { ...known, entries: { ...known.entries, [round]: text } }
  for (const [answers, cleared, rounds] of [
    [[known, null], false, 0], [[known, null], true, 0], [[before, null], false, 1], [[before, null], true, 0], [[before, known], false, 0], [[before, known], true, 0]
  ] as const) {
    const left = [...answers]
    const app = appStore({ read: () => left.shift() ?? null, write: () => true, keepHistory: () => true, clearHistory: async () => cleared })
    assert.equal(await app.clearHistory(), cleared)
    assert.deepEqual([app.get('gamelobby.profile'), stored(app).length], ['{}', rounds])
  }
})

test('a new player hears nothing, and neither does someone who had switched it off', t => {
  const pc = computer(t)
  assert.equal(pc.start(4200).notice, false)
  const other = computer(t)
  for (const [key, text] of [profile({ name: 'Ada' }), ['gamelobby.history-off', '1']]) other.at(4200).set(key!, text!)
  const { app, notice } = other.start(4200)
  assert.deepEqual([app.history(), notice, app.get('gamelobby.history-told')], [false, false, '1'])
})

test('an app that does not answer keeps nothing', () => {
  const silent = appStore({ read: () => null, write: () => false, keepHistory: () => false, clearHistory: async () => { throw new Error('Gone') } })
  assert.deepEqual([silent.history(), silent.trouble, silent.older], [false, true, false])
  assert.throws(() => silent.change({ 'gamelobby.profile': '{}' }))
  assert.throws(() => silent.keepHistory(true))
  assert.equal(silent.history(), false)
})
