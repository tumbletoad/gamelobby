// What the desktop app remembers, across real restarts on different ports, in a data folder of its own.
// Nothing appears on screen and everything listens on 127.0.0.1.
// node --import tsx tests/app/restarts.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { stage as stageLobby } from '../../scripts/stage.ts'
import { stage as stageApp } from '../../desktop/scripts/build.mjs'
import { makeFixture } from '../packages/fixture.ts'

const electron = createRequire(resolve('desktop/package.json'))('electron')
await mkdir('.audit', { recursive: true })
const out = resolve(await mkdtemp('.audit/restarts-'))
process.env.GAMELOBBY_WORK = out
await stageLobby(join(out, 'dist'), [await makeFixture(join(out, 'games', 'signal'), 'signal')])
await stageApp(join(out, 'dist'), join(out, 'app'))
process.env.GAMELOBBY_COMMAND = JSON.stringify([electron, join(out, 'app')])
const { launch, until } = await import('../../desktop/tests/app.mjs')

const button = (page, name) => page.getByRole('button', { name, exact: true })
const listen = port => new Promise((done, fail) => { const server = createServer().once('error', fail).listen(port, '127.0.0.1', () => done(server)) })
const release = server => new Promise(done => server.close(done))
// Both are held at once, so they differ.
const held = [await listen(0), await listen(0)]
const [usual, other] = held.map(server => server.address().port)
await Promise.all(held.map(release))
assert.notEqual(usual, other)
const at = port => 'http://127.0.0.1:' + port
const data = await mkdtemp(join(out, 'data-'))
const saved = join(data, 'saved.json'), consent = join(data, 'history-on')
const faults = []

/** Runs the app once and ends it as a player would. It must get this port, or with `elsewhere`, while both named ports are held, any other. */
async function run(port, act, { folder = data, elsewhere = false } = {}) {
  const app = await launch({ data: folder, env: { GAMELOBBY_PORT: String(port) } })
  try {
    const { page } = await app.attach()
    page.on('pageerror', error => faults.push(error.message))
    await page.locator('h1').waitFor()
    const origin = await page.evaluate(() => location.origin)
    if (elsewhere) {
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.ok(![at(usual), at(other)].includes(origin), origin)
    } else assert.equal(origin, at(port))
    const result = await act(page)
    await app.quit()
    // The server goes just after the app. The next run may need its port.
    if (!elsewhere) await until('the port', () => listen(port).then(server => release(server).then(() => true), () => false))
    return result
  } finally {
    const end = await app.stop(true)
    if (end.code !== 0 || end.forced) console.log('INFO  the app ended with ' + JSON.stringify(end))
  }
}
/** What the other port still holds, seen before a clear. The app takes older data along when it opens, so this opens a copy. */
async function uncleared(act) {
  const folder = await mkdtemp(join(out, 'copy-'))
  // Chromium's links name the process and socket of the original.
  await cp(data, folder, { recursive: true, filter: async path => !(await lstat(path)).isSymbolicLink() })
  await run(other, act, { folder })
}
const stored = page => page.evaluate(() => ({ ...localStorage }))
const round = at => JSON.stringify({ at, game: 'Signal', map: 'Relay', outcome: 'won', score: 1, stats: [] })
const history = async page => {
  await button(page, 'History').click()
  return { on: await page.getByRole('switch', { name: 'Keep a history' }).isChecked(), rounds: await page.locator('.rounds li').count() }
}
async function play(page) {
  await page.locator('.game', { hasText: 'Signal' }).getByRole('button', { name: 'Create party' }).click()
  await button(page, 'Launch').click()
  const game = page.frameLocator('iframe')
  await game.locator('body[data-started="true"]').waitFor({ timeout: 20_000 })
  for (let tap = 0; tap < 3; tap++) await game.getByText('Tap').click()
  await button(page, 'Rematch').waitFor()
}
const old = page => page.getByText('Data from earlier versions')
const clearOld = async page => {
  await button(page, 'Clear old data').click()
  await button(page, 'Clear old data?').click()
  await page.getByText('History and old data are cleared.').waitFor()
  assert.equal(await page.getByRole('alert').count(), 0)
}
const off = page => page.getByRole('alert').filter({ hasText: 'History is off. You can turn it on in History.' })

try {
  // Earlier versions kept things under the address: a name, keys and rounds under one port, an opt-out under another.
  await run(usual, async page => {
    assert.equal(await page.getByRole('alert').count(), 0)
    await page.evaluate(entry => { localStorage.setItem('gamelobby.round.5.a', entry); localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', theme: 'dark', fullscreen: false, games: { signal: { local: { volume: 0.5 } } } })) }, round(5))
  })
  await run(other, page => page.evaluate(entry => { localStorage.setItem('gamelobby.history-off', '1'); localStorage.setItem('gamelobby.round.6.a', entry) }, round(6)))
  await rm(saved, { force: true })
  await rm(join(data, 'window.json'), { force: true })

  await run(usual, async page => {
    await off(page).waitFor()
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Noor')
    assert.deepEqual(await stored(page), {})
    assert.deepEqual(await history(page), { on: false, rounds: 1 })
    await page.locator('.rail .games').click()
    await play(page)
    assert.deepEqual(await history(page), { on: false, rounds: 1 }, 'nothing is recorded without a choice')
    assert.equal(existsSync(consent), false)
  })
  assert.equal(JSON.parse(JSON.parse(await readFile(saved, 'utf8')).entries['gamelobby.profile']).games.signal.local.volume, 0.5)
  console.log('PASS  older data comes along, and is no choice')

  // Both named ports are taken, so the app falls back to any other, and any port it picks itself is another too.
  const taken = []
  try {
    for (const port of [usual, other]) taken.push(await listen(port))
    await run(usual, async page => {
      assert.equal(await page.getByLabel('Your name').inputValue(), 'Noor')
      assert.equal((await history(page)).on, false)
      await page.getByRole('switch', { name: 'Keep a history' }).check()
    }, { elsewhere: true })
    await run(usual, async page => {
      assert.equal((await history(page)).on, true)
      await page.locator('.rail .games').click()
      await play(page)
      assert.equal((await history(page)).rounds, 2)
      await page.getByRole('switch', { name: 'Keep a history' }).uncheck()
    }, { elsewhere: true })
    for (let n = 0; n < 2; n++) assert.deepEqual(await run(0, history, { elsewhere: true }), { on: false, rounds: 2 })
  } finally {
    await Promise.all(taken.map(release))
  }
  assert.deepEqual(await run(usual, history), { on: false, rounds: 2 })
  console.log('PASS  choices hold on every port')

  // The other old port still has its round until somebody opens it or clears the history.
  await uncleared(async page => {
    assert.equal(await off(page).count(), 0, 'its opt-out is there')
    assert.deepEqual(await history(page), { on: false, rounds: 3 }, 'and its round')
  })
  assert.equal(await run(usual, async page => {
    await button(page, 'History').click()
    // A game that was paused after a graphics failure stays paused.
    await page.evaluate(() => sessionStorage.setItem('gamelobby-paused', 'signal'))
    await page.reload()
    await button(page, 'History').click()
    await page.getByText('Clearing also removes any settings from earlier versions').waitFor()
    await button(page, 'Clear history').click()
    await button(page, 'Clear all?').click()
    await page.locator('.rounds li').first().waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('gamelobby-paused')), 'signal')
    return page.getByRole('switch', { name: 'Keep a history' }).isChecked()
  }), false)
  await run(other, async page => {
    assert.deepEqual(await stored(page), {}, 'cleared under a port nobody opened')
    assert.deepEqual(await history(page), { on: false, rounds: 0 })
  })
  console.log('PASS  a clear reaches the other ports')

  // The first start after an update, on a port without older rounds. Another one still has them, and nobody plays first.
  await run(other, page => page.evaluate(entry => { localStorage.setItem('gamelobby.round.7.a', entry); localStorage.setItem('gamelobby.profile', '{"name":"Old name"}') }, round(7)))
  await rm(saved)
  await uncleared(async page => {
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Old name')
    assert.deepEqual(await history(page), { on: false, rounds: 1 })
  })
  await run(usual, async page => {
    await page.getByLabel('Your name').fill('Ada')
    assert.deepEqual(await history(page), { on: false, rounds: 0 })
    await page.getByRole('switch', { name: 'Keep a history' }).check()
    await clearOld(page)
  })
  for (const port of [other, usual]) await run(port, async page => {
    assert.deepEqual(await stored(page), {})
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Ada')
    assert.deepEqual(await history(page), { on: true, rounds: 0 }, 'nothing came back, and the choice stays')
    assert.equal(await old(page).count(), 1)
  })
  console.log('PASS  old data can go without a round in the list')

  // An earlier version runs again after a clear, under another port. It leaves the app's own file alone, so nothing here can tell.
  const before = await readFile(saved, 'utf8')
  await run(other, page => page.evaluate(entry => { localStorage.setItem('gamelobby.round.8.a', entry); localStorage.setItem('gamelobby.profile', '{"name":"Old name"}') }, round(8)))
  assert.equal(await readFile(saved, 'utf8'), before)
  await uncleared(async page => assert.deepEqual(await history(page), { on: true, rounds: 1 }))
  await run(usual, async page => {
    assert.deepEqual(await history(page), { on: true, rounds: 0 })
    await clearOld(page)
  })
  await run(other, async page => {
    assert.deepEqual(await stored(page), {})
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Ada')
    assert.deepEqual(await history(page), { on: true, rounds: 0 })
  })
  await run(usual, async page => { await history(page); await page.getByRole('switch', { name: 'Keep a history' }).uncheck() })
  console.log('PASS  and once more after an earlier version ran again')

  // Damage and a missing file are no choice either.
  await writeFile(saved, '{"version":1,"ent')
  await run(usual, async page => {
    await page.getByRole('alert').filter({ hasText: 'could not be read' }).waitFor()
    assert.equal((await history(page)).on, false)
    await page.locator('.rail .games').click()
    const field = page.getByLabel('Your name')
    const read = await page.evaluate(() => { const from = performance.now(); for (let n = 0; n < 50; n++) gamelobby.saved.read(); return (performance.now() - from) / 50 })
    await page.evaluate(() => {
      window.pauses = []
      let from
      addEventListener('input', () => { from = performance.now() }, true)
      addEventListener('input', () => { window.pauses.push(performance.now() - from) })
    })
    await field.pressSequentially('abcdefghijklmnopqrstuvwx', { delay: 20 })
    const pauses = (await page.evaluate(() => window.pauses)).sort((a, b) => a - b)
    assert.equal(pauses.length, 24)
    console.log(`INFO  one read ${read.toFixed(2)} ms, one typed letter ${pauses[12].toFixed(1)} ms at the median and ${pauses[23].toFixed(1)} ms at most`)
  })
  await rm(saved)
  await run(usual, async page => assert.deepEqual(await history(page), { on: false, rounds: 0 }))
  // The game's frame has no way in, and neither has a call the page cannot make.
  await run(usual, async page => {
    await page.getByLabel('Your name').fill('Noor')
    await play(page)
    const refused = await page.evaluate(() => [gamelobby.saved.write({ other: 'x' }), gamelobby.saved.write({ 'gamelobby.round.9.a': '{}' }), gamelobby.saved.write(null), gamelobby.saved.keepHistory('yes')])
    assert.deepEqual(refused, [false, false, false, false])
    await button(page, 'Rematch').click()
    await page.frameLocator('iframe').locator('body[data-started="true"]').waitFor()
    assert.deepEqual(await page.frames()[1].evaluate(() => typeof window.gamelobby), 'undefined')
  })
  assert.equal(existsSync(consent), false)
  console.log('PASS  damage is no choice, and only the page can ask')
  assert.deepEqual(faults, [])
} finally {
  await rm(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
