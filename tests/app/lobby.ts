// Drives the real interface, server and sandbox with two sample games.
// node --import tsx tests/app/lobby.ts [--only=party,keys]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, Page, WebSocketRoute } from 'playwright-core'
import { stage } from '../../scripts/stage'
import { makeFixture } from '../packages/fixture'
import { engine, launch } from './browser.mjs'

await mkdir('.audit', { recursive: true })
const out = await mkdtemp('.audit/app-check-')
const games = await Promise.all(['signal', 'orbit'].map(id => makeFixture(join(out, 'games', id), id)))
await stage(join(out, 'dist'), games)
const service = spawn(process.execPath, [join(out, 'dist/server.mjs')], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
})
let base = ''
let browser: Browser

let failed = false

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name, exact: true })
const game = (page: Page) => page.frameLocator('iframe')

async function open(name = '', url = base) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  if (engine === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => { failed = true; console.error('FAIL ', name, error.message) })
  await page.goto(url)
  await page.locator('h1').waitFor()
  if (name) await page.getByLabel('Your name').fill(name)
  return page
}
async function create(name: string, gameName = 'Signal') {
  const page = await open(name)
  await page.locator('.game', { hasText: gameName }).getByRole('button', { name: 'Create party' }).click()
  await heading(page, 'Your party').waitFor()
  return page
}
async function invite(host: Page, name: string) {
  const link = await host.getByLabel('Invite link').inputValue()
  const page = await open(name, link)
  await button(page, 'Join party').click()
  await heading(page, /'s party$/).waitFor()
  await host.locator('.board .name', { hasText: name }).waitFor()
  return page
}
async function chooseMap(host: Page, name: string, index = 0) {
  await button(host, 'Change map').click()
  await host.getByRole('dialog').locator('.choice', { hasText: name }).nth(index).click()
  await button(host, 'Use this map').click()
}
const playing = (page: Page) => game(page).locator('body[data-started="true"]').waitFor({ timeout: 15_000 })

// Headless WebKit on Windows refuses pointer lock even while it reports focus.
const canCapture = engine !== 'webkit' || process.platform !== 'win32'

const scenarios: Record<string, () => Promise<void>> = {
  async party() {
    const host = await create('Morgan')
    await button(host, 'Copy link').click()
    await button(host, 'Copied').waitFor()
    if (engine === 'chromium') assert.equal(await host.evaluate(() => navigator.clipboard.readText()), await host.getByLabel('Invite link').inputValue())
    const guest = await invite(host, 'River')

    const target = host.getByRole('spinbutton', { name: 'Target' })
    await target.fill('99')
    await target.press('Enter')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('8', { exact: true }).waitFor()
    await target.press('ArrowDown')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('7', { exact: true }).waitFor()
    await target.fill('4')
    await target.press('ArrowUp')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('5', { exact: true }).waitFor()
    await target.fill('2')
    await target.press('Tab')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('2', { exact: true }).waitFor()
    assert.equal(await guest.getByRole('spinbutton', { name: 'Target' }).count(), 0, 'a guest cannot edit the rules')
    assert.equal(await button(guest, 'Launch').count(), 0)

    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    assert.equal(await game(guest).locator('body').getAttribute('data-rules'), '{"goal":2}')
    await game(guest).getByText('Tap').click()
    await host.locator('.tally', { hasText: 'River' }).getByText('1').waitFor()
    await game(guest).getByText('Tap').click()
    await heading(guest, 'You win').waitFor()
    await heading(host, 'River wins').waitFor()
    assert.deepEqual(await host.locator('.scores tbody tr').first().locator('th, td').allTextContents(), ['River', '2', '2'])
    // Each device keeps its own result, and nothing about anyone else.
    const rows = (page: Page) => page.locator('.rounds li')
    for (const [page, outcome, score] of [[host, 'Lost', '0'], [guest, 'Won', '2']] as const) {
      await button(page, 'History').click()
      await rows(page).filter({ hasText: outcome }).filter({ hasText: 'Relay' }).filter({ hasText: 'Score ' + score }).waitFor()
      const stored = await page.evaluate(() => localStorage.getItem('gamelobby.rounds')!)
      assert.deepEqual(Object.keys(JSON.parse(stored)[0]).sort(), ['at', 'game', 'map', 'outcome', 'score', 'stats'])
      assert.doesNotMatch(stored, /Morgan|River|join|http/)
      await page.locator('.rail .party').click()
    }
    await button(host, 'Rematch').click()
    await Promise.all([playing(host), playing(guest)])
    await host.getByRole('timer').getByText('0:02').waitFor()
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await heading(guest, "Morgan's party").waitFor()
    await button(guest, 'Settings').click()
    await button(host, 'History').click()
    assert.equal(await rows(host).count(), 1, 'a round that was cut short does not count')
    await button(host, 'Clear history').click()
    await button(host, 'Clear all?').click()
    await rows(host).waitFor({ state: 'detached' })
    assert.equal(await host.evaluate(() => localStorage.getItem('gamelobby.rounds')), null)
    const files = guest.getByRole('region', { name: 'Downloads' })
    await files.getByText(/MB$/).waitFor()
    await button(guest, 'Clear game files').click()
    await button(guest, 'Clear all?').click()
    await files.getByText('None', { exact: true }).waitFor()
    assert.equal(await guest.locator('iframe').count(), 0)
  },

  async teams() {
    const host = await create('Kit', 'Orbit')
    const guest = await invite(host, 'Ash')
    await chooseMap(host, 'Double', 1)
    await heading(guest, 'Double').first().waitFor()
    const side = (page: Page, team: string) => page.locator('.sides > div', { hasText: team })
    const from = await side(host, 'Sun').getByText('Ash').count() ? 'Sun' : 'Moon'
    const to = from === 'Sun' ? 'Moon' : 'Sun'
    await button(guest, `Join ${to}`).click()
    await side(host, to).getByText('Ash').waitFor()
    await button(guest, `Join ${from}`).click()
    await side(host, from).getByText('Ash').waitFor()
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    if (canCapture) {
      await game(host).getByText('Capture').click()
      // Read at once: another test window can take the focus, and with it the lock, at any moment.
      await host.waitForFunction(() => {
        const { x, y, width, height } = document.querySelector('iframe')!.getBoundingClientRect()
        return document.getElementById('app')!.hidden && !x && !y && width === innerWidth && height === innerHeight
      })
      await game(host).locator('body').evaluate(() => document.exitPointerLock())
      await host.locator('.matchbar').waitFor()
    }
    await button(host, 'Preferences').click()
    const volume = host.getByRole('spinbutton', { name: 'Volume' })
    assert.equal(await host.evaluate(() => document.activeElement?.className), 'sheet', 'focus moves into the sheet')
    await host.keyboard.press('Escape')
    await volume.waitFor({ state: 'detached' })
    assert.equal(await host.evaluate(() => document.activeElement?.id), 'open-preferences', 'focus returns to the opener')
    await host.keyboard.press('Enter')
    await volume.fill('0,8')
    await volume.press('Enter')
    await game(host).locator('body[data-local*="0.8"]').waitFor()
    await button(host, 'Close').click()
    await game(guest).getByText('Tap').click()
    await game(guest).getByText('Tap').click()
    await heading(host, `${from} wins`).waitFor()
    await host.getByRole('radio', { name: 'Players' }).check()
    await side(host, from).getByText('Ash').waitFor()
  },

  /** Answers arrive late and in order, as they do from a friend across town. */
  async delays() {
    const context = await browser.newContext()
    const page = await context.newPage()
    let delay = 0
    await page.routeWebSocket('**/ws*', socket => {
      const server = socket.connectToServer()
      server.onMessage(message => void setTimeout(() => socket.send(message), delay))
    })
    await page.goto(base)
    await page.getByLabel('Your name').fill('Imke')
    await page.locator('.game', { hasText: 'Signal' }).getByRole('button', { name: 'Create party' }).click()
    await heading(page, 'Your party').waitFor()
    delay = 400
    const target = page.getByRole('spinbutton', { name: 'Target' })
    for (let i = 0; i < 3; i++) {
      await target.press('ArrowUp')
      await page.waitForTimeout(250)
    }
    assert.equal(await target.inputValue(), '6', 'an answer to an older step does not undo a newer one')
    await page.getByRole('switch', { name: 'Practice' }).check()
    await page.waitForTimeout(2500)
    assert.equal(await target.inputValue(), '6', 'the host holds the same value')
    assert.equal(await page.getByRole('switch', { name: 'Practice' }).isChecked(), true)

    const other = await create('Teun')
    const link = await other.getByLabel('Invite link').inputValue()
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await page.goto(link)
    await page.reload()
    await button(page, 'Join party').click()
    await page.waitForTimeout(150)
    assert.equal(await button(page, 'Joining').isDisabled(), true, 'one join at a time')
    await button(page, 'Not now').click()
    await page.waitForTimeout(1000)
    await heading(page, 'Games').waitFor()
    assert.equal(await other.locator('.board .name').count(), 1, 'not now means not now')

    // An invitation that fails stays in view, also when it replaced a party.
    await page.locator('.game', { hasText: 'Signal' }).getByRole('button', { name: 'Create party' }).click()
    await heading(page, 'Your party').waitFor()
    await page.evaluate(() => { location.hash = '#join=AAAABBBB' })
    await button(page, 'Join party').click()
    await page.getByRole('alert').waitFor()
    await button(page, 'Join party').waitFor()
  },

  async refusals() {
    const page = await open()
    await button(page, 'Create party').first().click()
    await page.getByText('Friends need a name to recognise you.').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'player-name')
    await page.keyboard.type('Noor')
    await page.getByLabel('Join a friend').fill('nonsense')
    await button(page, 'Join').click()
    await page.getByRole('alert').filter({ hasText: 'not an invitation' }).waitFor()
    await page.getByLabel('Join a friend').fill('aaaa bbbb')
    await button(page, 'Join').click()
    await page.getByRole('alert').filter({ hasText: /room|party|invitation/i }).waitFor()

    await button(page, 'Settings').click()
    const own = page.getByLabel('Your name')
    await own.fill('No\u202Eor')
    await own.press('Enter')
    await page.getByRole('alert').filter({ hasText: 'visible characters' }).waitFor()
    assert.equal(await own.inputValue(), 'Noor')

    const host = await create('Sol')
    const guest = await invite(host, 'Jules')
    await button(host, 'Remove Jules').click()
    await button(host, 'Remove Jules?').click()
    await guest.getByRole('alert').waitFor()
    await host.locator('.board .name', { hasText: 'Jules' }).waitFor({ state: 'detached' })
    const heir = await invite(host, 'Robin')
    await button(host, 'Leave').click()
    await button(host, 'Leave the party?').click()
    await heading(host, 'Games').waitFor()
    assert.equal(new URL(host.url()).hash, '')
    await heading(heir, 'Your party').waitFor()
  },

  async interruption() {
    const host = await create('Wim')
    const context = await browser.newContext()
    const guest = await context.newPage()
    let line: WebSocketRoute | undefined
    let blocked = false
    await guest.routeWebSocket('**/ws*', socket => {
      if (blocked) return void socket.close()
      line = socket
      socket.connectToServer()
    })
    await guest.goto(await host.getByLabel('Invite link').inputValue())
    await guest.getByLabel('Your name').fill('Zoë')
    await button(guest, 'Join party').click()
    await heading(guest, "Wim's party").waitFor()
    blocked = true
    await line!.close()
    await guest.getByText('Connection lost. Trying again', { exact: true }).waitFor()
    await guest.getByText('Your place is kept for a moment.').waitFor()
    await guest.locator('.rail .games').click()
    assert.equal(await guest.locator('.map:enabled, .game .primary:enabled').count(), 0, 'nothing can be chosen offline')
    await guest.locator('.rail .party').click()
    await host.locator('.board li', { hasText: 'Zoë' }).getByText('Reconnecting').waitFor()
    assert.equal(await button(host, 'Launch').isDisabled(), true)
    blocked = false
    await guest.locator('.status .online').waitFor()
    await host.locator('.board li', { hasText: 'Zoë' }).getByText('Reconnecting').waitFor({ state: 'detached' })
  },

  async keys() {
    const page = await open('Luc')
    await button(page, 'Settings').click()
    const tap = page.getByRole('button', { name: /^Tap:/ }).first()
    await tap.click()
    await page.keyboard.press('Escape')
    assert.match(await tap.textContent() ?? '', /Space/)
    await tap.click()
    await page.keyboard.press('KeyJ')
    assert.match(await tap.textContent() ?? '', /^J$/)
    await tap.click()
    await tap.click({ button: 'right' })
    assert.equal(await tap.textContent(), 'Right mouse')
    await page.getByRole('radio', { name: 'Dark' }).check()
    await page.reload()
    await page.locator('h1').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
    await button(page, 'Settings').click()
    assert.equal(await tap.textContent(), 'Right mouse')
    await button(page, 'Restore defaults').first().click()
    assert.match(await tap.textContent() ?? '', /Space/)
  },

  /** From a cold start to a running match without a mouse. */
  async keyboard() {
    const page = await open()
    const press = async (...keys: string[]) => { for (const key of keys) await page.keyboard.press(key) }
    async function reach(name: string) {
      for (let i = 0; i < 60; i++) {
        const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent)
        if (focused?.trim() === name) return
        await press('Tab')
      }
      assert.fail(`Tab never reached ${name}`)
    }
    await page.locator('#player-name:focus').waitFor()
    await page.keyboard.type('Bo')
    await reach('Create party')
    await press('Enter')
    await heading(page, 'Your party').waitFor()
    await reach('Change map')
    await press('Enter')
    await page.getByRole('dialog').waitFor()
    await press('ArrowDown', 'Enter')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await heading(page, 'Double').first().waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Change map', 'focus returns to the opener')
    await reach('Launch')
    await press('Enter')
    await playing(page)
  }
}

if (!canCapture) console.log('SKIP  pointer lock is unverified in WebKit on Windows')
const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7).split(',')
const chosen = Object.keys(scenarios).filter(name => !only || only.includes(name))
async function check(name: string) {
  try {
    await scenarios[name]!()
    console.log('PASS ', name)
  } catch (error) {
    failed = true
    console.error('FAIL ', name, error)
  }
}
try {
  const died = once(service, 'exit').then(() => { throw new Error('The server exited') })
  const [line] = await Promise.race([once(service.stdout, 'data'), died])
  base = String(line).trim().split(/\s+/).at(-1)!
  browser = await launch()
  await Promise.all(chosen.filter(name => name !== 'teams').map(check))
  // Capturing the mouse needs the focus, which other windows would take.
  if (chosen.includes('teams')) await check('teams')
} finally {
  await browser!?.close()
  service.kill()
  await rm(out, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
