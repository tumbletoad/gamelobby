// Play the tutorial using only its public controls, canvas description and the lobby.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium, firefox, webkit } from 'playwright-core'
import { makeFixture } from '../packages/fixture.ts'
import { beginGameBuild } from '../../sdk/build.mjs'
import { stage } from '../../scripts/stage.ts'
import { fileURL } from '../../shared/package.ts'
import { host } from '../host.mjs'
import { button, scoreTable } from './seat.mjs'
import { openParty } from './party.mjs'

const garden = page => page.frameLocator('iframe').locator('canvas[aria-label*=" of 6 is glowing."]')
async function strike(page, { miss = false, key = 'Space', other } = {}) {
  await page.bringToFront()
  const canvas = garden(page)
  const read = async () => {
    const label = await canvas.getAttribute('aria-label')
    const match = /^Bell ([1-6]) of 6 is glowing\. You are at bell ([1-6])\.$/.exec(label)
    assert.ok(match, label)
    return { glowing: Number(match[1]), aim: Number(match[2]) }
  }
  const { glowing, aim } = await read()
  const offset = (glowing - aim + (miss ? 1 : 0) + 6) % 6
  for (let i = 0; i < Math.min(offset, 6 - offset); i++) {
    await page.keyboard.press(offset <= 3 ? 'ArrowRight' : 'ArrowLeft')
  }
  assert.equal((await read()).aim, (aim - 1 + offset) % 6 + 1)
  await page.keyboard.press(key)
  if (other) {
    // Wait until both seats see the next turn. A late strike for a previous turn is ignored.
    await Promise.all([page, other].map(p => p.frameLocator('iframe')
      .locator('canvas[aria-label*=" of 6 is glowing."]:not([aria-label^="Bell ' + glowing + ' of"])').waitFor()))
    assert.notEqual((await read()).glowing, glowing)
  }
}

async function results(page, expected) {
  const table = scoreTable(page)
  await table.waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Player', 'Rings', 'Misses', 'Score'])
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
  const inventory = async id => (await fetch(base + 'play/bell-garden/' + id + '/package.json')).json()
  const eclipse = await inventory('eclipse')
  const courtyard = await inventory('courtyard')
  const paths = resources => resources.map(f => fileURL(f.digest))
  const cold = paths([...eclipse.core, ...eclipse.map])
  assert.deepEqual(courtyard.core, eclipse.core)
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
    await Promise.all(players.map(page => garden(page).waitFor()))
    assert.deepEqual(files.splice(0).sort(), [...expected, ...expected].sort())
  }

  const personal = () => guest.getByRole('radio', { name: 'You', exact: true }).check()
  const marker = guest.getByRole('combobox', { name: 'Marker' })
  await personal()
  await marker.selectOption('diamond')
  await set('Round length', '5')
  await start('Launch', cold)
  await strike(guest, { other: captain })
  await strike(captain, { miss: true })
  for (const page of players) await results(page, {
    'Player 1': ['0', '1', '-1'], 'Player 2': ['1', '0', '1'],
    Dawn: ['', '', '-1'], Dusk: ['', '', '1']
  })
  await start('Rematch', [])
  await button(captain, 'End match').click()
  await button(captain, 'End for everyone?').click()
  await choose('Courtyard')
  await set('Bells to win', '2')
  await start('Launch', paths(courtyard.map).filter(path => !cold.includes(path)))

  await button(guest, 'Preferences').click()
  await guest.getByRole('button', { name: /^Ring:/ }).click()
  await guest.keyboard.press('KeyJ')
  await button(guest, 'Close').click()
  // Firefox restores keyboard focus on the next task after closing a panel.
  await guest.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
  await strike(guest, { key: 'KeyJ', other: captain })
  await drop()
  assert.ok(await Promise.race([resumed.promise, guest.waitForTimeout(10_000)]), 'A snapshot arrived on a new connection')
  await strike(captain, { other: guest })
  await strike(guest, { key: 'KeyJ' })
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
  await choose('Courtyard')
  assert.equal(await captain.getByLabel('Invite link').inputValue(), invite)
  await personal()
  await marker.locator('option[value="diamond"]:checked').waitFor({ state: 'attached' })
  assert.equal(await captain.getByRole('spinbutton', { name: 'Bells to win' }).inputValue(), '8')
  await start('Launch', [])
  await guest.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
  await strike(guest, { key: 'KeyJ', other: captain })
  assert.deepEqual(errors, [])
}

const parent = await realpath(tmpdir())
const work = await mkdtemp(join(parent, 'gamelobby-example-'))
const out = join(work, 'site')
const engine = process.env.BROWSER || 'chromium'
const files = []
let service, browser
try {
  const finish = await beginGameBuild()
  const companion = await makeFixture(join(work, 'signal'))
  await finish(join(companion.root, 'dist'))
  await stage(out, [
    { root: resolve('examples/bell-garden'), id: 'bell-garden', sdk: true },
    { ...companion, sdk: true }
  ])
  service = await host(out, '127.0.0.1', url => files.push(url))
  browser = await { chromium, firefox, webkit }[engine].launch(engine === 'chromium'
    ? { channel: process.env.BROWSER_CHANNEL || 'chrome' } : {})
  await play(browser, service.base, files)
  console.log('PASS ', engine, browser.version(), 'Bell Garden teams, rematch, race, new key, recovery and a change of games.')
} finally {
  await browser?.close()
  await service?.close()
  if (dirname(await realpath(work)) === parent) await rm(work, { recursive: true, force: true, maxRetries: 3 })
}
