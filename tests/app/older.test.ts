import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createSaved } from '../../desktop/src/saved'
import { takeOlder } from '../../web/older'
import { loadProfile } from '../../web/profile'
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
    start(port: number) {
      const saved = createSaved(folder, async () => { for (const entries of ports.values()) entries.clear() })
      const app = appStore({ ...saved, write: (changes, older) => saved.write(changes, older) })
      const entries = at(port)
      const from: Store = {
        get: key => entries.get(key) ?? null, keys: () => [...entries.keys()], history: () => !entries.has('gamelobby.history-off'), keepHistory() {},
        change(changes: Changes) { for (const [key, text] of Object.entries(changes)) text === null ? entries.delete(key) : entries.set(key, text) }
      }
      const notice = takeOlder(app, from)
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
  assert.deepEqual([first.profile.name, first.profile.games, first.rounds, first.app.history(), first.notice], ['Noor', keys, [2, 1], false, true])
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
  assert.deepEqual([own.name, own.theme, own.games], ['Noor', 'system', { ...keys, tag: { local: { jump: 'KeyT' } } }])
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
  assert.deepEqual(pc.start(4202).profile.games, { arena: { local: { slide: 'KeyC', aim: 1, jump: 'KeyJ' }, player: { color: 'red' } } })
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
