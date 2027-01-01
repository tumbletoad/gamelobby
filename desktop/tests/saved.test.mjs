import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSaved } from '../src/saved.ts'

const round = 'gamelobby.round.1.a', profile = 'gamelobby.profile'

/** Lets a clear that began by itself come to its end. */
const settled = () => new Promise(done => setImmediate(done))

function place(t) {
  const folder = mkdtempSync(join(tmpdir(), 'gamelobby-saved-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  t.mock.method(console, 'error', () => {})
  let cleared = 0, clear = async () => {}
  return {
    file: join(folder, 'saved.json'), consent: join(folder, 'history-on'),
    start: () => createSaved(folder, async () => { cleared++; await clear() }),
    cleared: () => cleared, onClear(next) { clear = next }
  }
}

test('keeps nothing of a round until the player says so', t => {
  const at = place(t), app = at.start()
  assert.deepEqual(app.read(), { entries: {}, history: false, older: true, trouble: false })
  assert.equal(app.write({ [round]: '{}' }), false)
  assert.equal(app.write({ [profile]: '{"name":"Noor"}' }), true)
  assert.equal(app.keepHistory(true), true)
  assert.equal(app.write({ [round]: '{}' }), true)
  const next = at.start()
  assert.deepEqual(next.read().entries, { [profile]: '{"name":"Noor"}', [round]: '{}' })
  assert.equal(next.read().history, true)
  assert.equal(next.keepHistory(false), true)
  assert.equal(next.write({ 'gamelobby.round.2.b': '{}' }), false)
  assert.equal(existsSync(at.consent), false)
  assert.equal(at.start().read().history, false)
  assert.deepEqual(Object.keys(at.start().read().entries), [profile, round], 'off keeps what was there')
})

test('takes older rounds along once, and none after a clear', async t => {
  const at = place(t), app = at.start()
  assert.equal(app.write({ [profile]: '{}', [round]: '{}' }, true), true)
  assert.deepEqual([app.read().history, app.read().older], [false, false])
  assert.equal(app.write({ 'gamelobby.round.2.b': '{}' }, true), false)
  assert.equal(at.cleared(), 0)

  // The browser's own cleaning fails, so every start tries again. Until then nothing older comes in.
  at.onClear(async () => { throw new Error('Busy') })
  assert.equal(await app.clearHistory(), false)
  assert.deepEqual(app.read().entries, { [profile]: '{}' })
  const next = at.start()
  assert.equal(at.cleared(), 2)
  assert.equal(next.read().older, false)
  assert.equal(next.write({ [round]: '{}' }, true), false)
  await settled()
  at.onClear(async () => {})
  assert.equal(await next.clearHistory(), true)
  at.start()
  assert.equal(at.cleared(), 3)
})

test('never reads damage as a yes', t => {
  const at = place(t)
  const good = { version: 1, entries: { [profile]: '{}' } }
  for (const [text, entries, trouble, writes] of [
    ['', {}, true, true], ['{', {}, true, true], ['[]', {}, true, true], ['{"version":1}', {}, true, true], ['x'.repeat(5 * 1024 * 1024), {}, true, false],
    [JSON.stringify({ ...good, history: true }), good.entries, false, true],
    [JSON.stringify({ version: 1, entries: { ...good.entries, other: 'x', [round]: 5 } }), good.entries, true, true],
    [JSON.stringify({ ...good, version: 2 }), {}, true, false]
  ]) {
    writeFileSync(at.file, text)
    const app = at.start()
    assert.deepEqual(app.read(), { entries, history: false, older: !trouble, trouble }, text.slice(0, 60))
    assert.equal(app.write({ [profile]: '{"name":"Ada"}' }), writes)
    if (!writes) assert.equal(readFileSync(at.file, 'utf8'), text, 'a newer file stays as it is')
  }
  for (const text of ['', 'o', 'on\n', 'no', 'true']) {
    writeFileSync(at.consent, text)
    assert.equal(at.start().read().history, false)
  }
  // The choice does not depend on the other file.
  writeFileSync(at.consent, 'on')
  rmSync(at.file)
  assert.equal(at.start().read().history, true)
})

test('refuses what does not belong here, as a whole', t => {
  const app = place(t).start()
  app.keepHistory(true)
  const many = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`gamelobby.round.${i}.a`, '{}']))
  for (const changes of [null, 'x', [], { other: 'x' }, { __proto__x: 'x' }, { [profile]: 5 }, { [profile]: 'x'.repeat(64 * 1024 + 1) },
    { [round]: 'x'.repeat(32 * 1024 + 1) }, { 'gamelobby.round./../x': '{}' }, { 'gamelobby.history-off': '1' }, { [profile]: '{}', other: 'x' }, many]) {
    assert.equal(app.write(changes), false)
  }
  assert.deepEqual(app.read().entries, {})
  delete many['gamelobby.round.0.a']
  assert.equal(app.write(many), true)
  assert.equal(app.write({ 'gamelobby.round.61.a': '{}' }), false)
  assert.equal(app.write({ 'gamelobby.round.61.a': '{}', 'gamelobby.round.1.a': null }), true)
})

test('says so when the disk refuses, keeps the old state and tries again', async t => {
  const at = place(t), app = at.start()
  app.keepHistory(true)
  app.write({ [profile]: '{"name":"Ada"}', [round]: '{}' })
  // A folder in the way of the new file stops every write.
  mkdirSync(join(at.file + '.new', 'x'), { recursive: true })
  assert.equal(app.write({ [profile]: '{"name":"Kim"}' }), false)
  assert.equal(await app.clearHistory(), false)
  assert.deepEqual(app.read().entries, { [profile]: '{"name":"Ada"}', [round]: '{}' })
  rmSync(at.file + '.new', { recursive: true })
  assert.equal(app.write({ [profile]: '{"name":"Kim"}' }), true)

  // The same for the choice. It holds until the app closes, and closing tries once more.
  rmSync(at.consent)
  mkdirSync(join(at.consent, 'x'), { recursive: true })
  assert.equal(app.keepHistory(true), false)
  assert.equal(app.keepHistory(false), false)
  assert.equal(app.read().history, false)
  assert.equal(app.write({ 'gamelobby.round.2.b': '{}' }), false)
  rmSync(join(at.consent, 'x'), { recursive: true })
  rmSync(at.consent, { recursive: true })
  writeFileSync(at.consent, 'on')
  app.quit()
  assert.equal(at.start().read().history, false)
})

test('cleans the browser under a file it cannot read, which stays', async t => {
  const at = place(t), text = '{"version":2}'
  writeFileSync(at.file, text)
  const app = at.start()
  assert.equal(await app.clearHistory(), false, 'the file may hold rounds')
  assert.deepEqual([at.cleared(), readFileSync(at.file, 'utf8')], [1, text])
})

test('a clear that would happen again at the next start is not done', async t => {
  const at = place(t), app = at.start(), block = at.file + '.new'
  // The disk refuses once the browser is clean.
  at.onClear(async () => { mkdirSync(join(block, 'x'), { recursive: true }) })
  assert.equal(await app.clearHistory(), false)
  assert.equal(JSON.parse(readFileSync(at.file, 'utf8')).clearing, true)
  rmSync(block, { recursive: true })
  at.onClear(async () => {})
  assert.equal(await app.clearHistory(), true)
  const cleared = at.cleared()
  at.start()
  assert.equal(at.cleared(), cleared)
})

test('two clears at once are one, and give one answer', async t => {
  const at = place(t)
  at.onClear(async () => { throw new Error('Busy') })
  assert.equal(await at.start().clearHistory(), false)
  for (const works of [true, false]) {
    let settle
    at.onClear(() => new Promise((done, fail) => { settle = works ? done : () => fail(new Error('Busy')) }))
    // The start tries again by itself, and the player presses the button before it is done.
    const app = at.start(), before = at.cleared()
    // Not even a disk that refuses in between makes them differ.
    mkdirSync(join(at.file + '.new', 'x'), { recursive: true })
    const pressed = [app.clearHistory(), app.clearHistory()]
    rmSync(at.file + '.new', { recursive: true })
    assert.equal(at.cleared(), before)
    settle()
    assert.deepEqual(await Promise.all(pressed), [works, works])
    at.onClear(async () => { throw new Error('Busy') })
    if (works) await app.clearHistory()
  }
})
