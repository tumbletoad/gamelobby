// Play the optional example using only its public controls, canvas description and the lobby.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium, firefox, webkit } from 'playwright-core'
import { testChannel } from './chromium.ts'
import { makeFixture } from '../packages/fixture.ts'
import { beginGameBuild } from '../../sdk/build.mjs'
import { stage } from '../../scripts/stage.ts'
import { fileURL } from '../../shared/package.ts'
import { host } from '../host.mjs'
import { button, scoreTable } from './seat.mjs'
import { openParty } from './party.mjs'

const pitchCanvas = page => page.frameLocator('iframe').locator('canvas[aria-label*=" of 6."]')
async function pass(page, { miss = false, key = 'Space', other, clickOn } = {}) {
  await page.bringToFront()
  const canvas = pitchCanvas(page)
  const read = async () => {
    const label = await canvas.getAttribute('aria-label')
    const match = /^Open player ([1-6]) of 6\. Aiming at ([1-6])\. Ball with ([1-6])\.$/.exec(label)
    assert.ok(match, label)
    return { target: Number(match[1]), aim: Number(match[2]) }
  }
  const { target, aim } = await read()
  const to = (target - 1 + (miss ? 1 : 0)) % 6
  if (clickOn) {
    const points = JSON.parse(await readFile('examples/first-touch/maps/' + clickOn + '/layout.json', 'utf8'))
    const { width, height } = await canvas.boundingBox()
    const scale = Math.min(width / 1100, height / 760)
    const [x, y] = points[to]
    const depth = 1 + y / 1500
    // Hit the raised hand on a good pass and the shirt on a deliberate miss.
    const [dx, dy] = miss ? [0, -80] : [58, -175]
    await canvas.click({ position: {
      x: width / 2 + (x + dx * depth) * scale, y: height / 2 + (y + dy * depth) * scale
    } })
  } else {
    const offset = (to - (aim - 1) + 6) % 6
    for (let i = 0; i < Math.min(offset, 6 - offset); i++) {
      await page.keyboard.press(offset <= 3 ? 'ArrowRight' : 'ArrowLeft')
    }
    assert.equal((await read()).aim, to + 1)
    await page.keyboard.press(key)
  }
  if (other) {
    // Wait until both seats see the next turn. A late pass for a previous turn is ignored.
    await Promise.all([page, other].map(p => p.frameLocator('iframe')
      .locator('canvas[aria-label$="Ball with ' + target + '."]').waitFor()))
    assert.notEqual((await read()).target, target)
  }
}

async function results(page, expected) {
  const table = scoreTable(page)
  await table.waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Player', 'Passes', 'Misses', 'Score'])
  for (const [name, values] of Object.entries(expected)) {
    const row = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) })
    assert.deepEqual(await row.getByRole('cell').allTextContents(), values)
  }
}

async function play(browser, base, files) {
  const errors = []
  let drop, disconnected = false
  const resumed = Promise.withResolvers()
  const [captain, guest] = await openParty(browser, base, 1, 2, async (page, name) => {
    page.on('pageerror', e => errors.push(e.message))
    if (name !== 'Player 2') return
    await page.routeWebSocket('**/ws?*', client => {
      const upstream = client.connectToServer()
      if (!disconnected) {
        drop = () => {
          disconnected = true
          return Promise.all([client.close(), upstream.close()])
        }
        return
      }
      upstream.onMessage(packet => {
        client.send(packet)
        if (typeof packet !== 'string') resumed.resolve(true)
      })
    })
  })
  const players = [captain, guest]
  const invite = await captain.getByLabel('Invite link').inputValue()
  const inventory = async id => (await fetch(base + 'play/first-touch/' + id + '/package.json')).json()
  const court = await inventory('court')
  const pitch = await inventory('pitch')
  const paths = resources => resources.map(f => fileURL(f.digest))
  const cold = paths([...court.core, ...court.map])
  assert.deepEqual(pitch.core, court.core)
  assert.deepEqual(files, [], 'Choosing a map should not fetch its package')

  async function choose(map) {
    await button(captain, 'Change game or map').click()
    await captain.getByRole('dialog', { name: 'Choose a game and map' }).locator('.choice').filter({ hasText: map }).click()
    await button(captain, 'Use this map').click()
    for (const page of players) await page.getByRole('heading', { name: map, exact: true, level: 2 }).waitFor()
  }
  async function set(name, value) {
    const field = captain.getByRole('spinbutton', { name })
    await field.fill(value)
    await field.press('Enter')
  }
  async function start(action, expected) {
    await button(captain, action).click()
    await Promise.all(players.map(page => pitchCanvas(page).waitFor()))
    assert.deepEqual(files.splice(0).sort(), [...expected, ...expected].sort())
  }

  const personal = () => guest.getByRole('radio', { name: 'You', exact: true }).check()
  const marker = guest.getByRole('combobox', { name: 'Marker' })
  await personal()
  await marker.selectOption('diamond')
  await set('Round length', '5')
  await start('Launch', cold)
  await pass(guest, { other: captain })
  await pass(captain, { clickOn: 'court', miss: true })
  for (const page of players) await results(page, {
    'Player 1': ['0', '1', '-1'], 'Player 2': ['1', '0', '1'],
    Copper: ['', '', '-1'], Sky: ['', '', '1']
  })
  await start('Rematch', [])
  await button(captain, 'End match').click()
  await button(captain, 'End for everyone?').click()
  await choose('Club Pitch')
  const passes = captain.getByRole('spinbutton', { name: 'Passes to win' })
  assert.equal(await passes.inputValue(), '8', 'First visit uses Club Pitch’s default')
  await set('Passes to win', '2')
  await start('Launch', paths(pitch.map).filter(path => !cold.includes(path)))

  await button(guest, 'Preferences').click()
  await guest.getByRole('button', { name: /^Pass:/ }).click()
  await guest.keyboard.press('KeyJ')
  await button(guest, 'Close').click()
  // Firefox restores keyboard focus on the next task after closing a panel.
  await guest.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
  await pass(guest, { key: 'KeyJ', other: captain })
  await drop()
  assert.ok(await Promise.race([resumed.promise, guest.waitForTimeout(10_000)]), 'A snapshot arrived on a new connection')
  await pass(captain, { clickOn: 'pitch', other: guest })
  await pass(guest, { key: 'KeyJ' })
  for (const page of players) await results(page, { 'Player 1': ['1', '0', '1'], 'Player 2': ['2', '0', '2'] })
  assert.deepEqual(files, [], 'The returning guest kept the current map')

  // Both games call their score limit "goal". They have different valid
  // ranges and defaults. Each player's bindings belong to just one game.
  await choose('Relay')
  await personal()
  assert.equal(await guest.getByRole('combobox', { name: 'Badge' }).inputValue(), 'sky')
  assert.equal(await marker.count(), 0)
  assert.equal(await captain.getByRole('spinbutton', { name: 'Target' }).inputValue(), '3')
  assert.deepEqual(files, [])
  await button(captain, 'Launch').click()
  const tap = guest.frameLocator('iframe').locator('body[data-started=true] #tap')
  for (let i = 0; i < 3; i++) await tap.click()
  for (const page of players) {
    await page.getByRole('heading', { name: page === guest ? 'You win' : 'Player 2 wins', exact: true }).waitFor()
    assert.deepEqual(await scoreTable(page).getByRole('columnheader').allTextContents(), ['Player', 'Taps', 'Score'])
  }
  const relay = await (await fetch(base + 'play/signal/relay/package.json')).json()
  const firstVisit = paths([...relay.core, ...relay.map])
  assert.deepEqual(files.splice(0).sort(), [...firstVisit, ...firstVisit].sort())
  await choose('Club Pitch')
  assert.equal(await captain.getByLabel('Invite link').inputValue(), invite)
  await personal()
  await marker.locator('option[value="diamond"]:checked').waitFor({ state: 'attached' })
  assert.equal(await passes.inputValue(), '2', 'Returning to Club Pitch restores the completed round’s goal')
  await start('Launch', [])
  await guest.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
  await pass(guest, { key: 'KeyJ', other: captain })
  await pass(captain, { clickOn: 'pitch', other: guest })
  await pass(guest, { key: 'KeyJ' })
  for (const page of players) await results(page, { 'Player 1': ['1', '0', '1'], 'Player 2': ['2', '0', '2'] })
  assert.deepEqual(errors, [])
}

const parent = await realpath(tmpdir())
const work = await mkdtemp(join(parent, 'gamelobby-example-'))
const out = join(work, 'site')
const engine = process.env.BROWSER || 'chromium'
const files = []
let service, browser
try {
  const companion = await makeFixture(join(work, 'signal'))
  const finish = await beginGameBuild(companion.root)
  await finish(join(companion.root, 'dist'))
  await stage(out, [
    { root: resolve('examples/first-touch'), id: 'first-touch', sdk: true },
    { ...companion, sdk: true }
  ])
  service = await host(out, '127.0.0.1', url => files.push(url))
  browser = await { chromium, firefox, webkit }[engine].launch(engine === 'chromium'
    ? { channel: testChannel() } : {})
  await play(browser, service.base, files)
  console.log('PASS ', engine, browser.version(), 'First Touch keyboard and pointer, team match, rematch, race, new key, reconnect and game switch.')
} finally {
  await browser?.close()
  await service?.close()
  if (dirname(await realpath(work)) === parent) await rm(work, { recursive: true, force: true, maxRetries: 3 })
}
