// A real desktop host, one loopback HTTPS relay and separate Chrome guests.
// Only this private utility and this browser instance trust the disposable certificate.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import { gameBrowserArgs, testChannel } from './chromium.ts'
import { stage as stageDesktop } from '../../desktop/scripts/build.mjs'
import { stageRelay } from '../../scripts/release.ts'
import { stage } from '../../scripts/stage.ts'
import { makeFixture } from '../packages/fixture.ts'
import { disposableTLS } from '../relay/tls.ts'
import { utilityForTest } from '../relay/utility.ts'
import { arena } from './arena.mjs'
import { playThroughExpiry } from './expiry.mjs'
import { startOperator } from './operator.mjs'
import { button, exercise, scoreTable, visit, changeMap } from './seat.mjs'

const { values } = parseArgs({ options: {
  dist: { type: 'string', default: 'dist' }, fixture: { type: 'boolean' },
  'full-lease': { type: 'boolean' }
} })
const full = values['full-lease']
if (full && values.fixture) throw Error('--full-lease needs the built Arena. Omit --fixture.')
const root = await realpath(tmpdir())
const work = await mkdtemp(join(root, 'gamelobby-internet-'))
const dist = values.fixture ? join(work, 'site') : resolve(values.dist)
const appDir = join(work, 'app')
const data = join(work, 'profile')
const clipboard = join(work, 'link')
const operator = join(work, 'operator')
const key = randomBytes(32).toString('base64url')
let desktop, relay, browser
const errors = []
let interrupted = false
function interrupt() {
  interrupted = true
  // Closing these pages also wakes an active assertion or navigation.
  void browser?.close().catch(() => {})
  void desktop?.page?.close().catch(() => {})
}
function checkInterrupted() {
  if (interrupted) throw new Error('Test interrupted')
}
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, interrupt)

async function prepare(certificate) {
  if (values.fixture) await stage(dist, [await makeFixture(join(work, 'fixture'))])
  await stageRelay(operator, dist)
  await stageDesktop(dist, appDir)
  const lobby = join(appDir, 'lobby')
  await cp(await utilityForTest(lobby, certificate), join(lobby, 'server.mjs'))

  // Replace the clipboard import *only in the disposable copy*. A test must
  // never read or overwrite what the user has copied, even on failure.
  const path = join(appDir, 'main.mjs')
  const bundle = await readFile(path, 'utf8')
  const main = bundle.replace(/^(import \{ [^\n]*), clipboard, (.*\} from "electron";)$/m, '$1, $2')
  assert.ok(bundle !== main && !/^import .*\bclipboard\b/m.test(main), 'Could not isolate clipboard')
  await writeFile(path, `import { writeFileSync as copyForTest } from 'node:fs'
const clipboard = {writeText: value => copyForTest(${JSON.stringify(clipboard)}, value, {flag: 'wx', mode: 0o600})}
${main}`)
  execFileSync(process.execPath, ['--check', path], { windowsHide: true })
}

const toggle = page => page.getByRole('switch', { name: 'Invite over the internet', exact: true })
const internet = page => page.evaluate(() => window.gamelobby.internet.state())
const playing = page => page.locator('.matchbar .tally').first().waitFor({ state: 'attached', timeout: 100_000 })
const results = page => scoreTable(page).waitFor({ timeout: 310_000 })

// A guest has a tab open from a previous build. Load that actual module once,
// then let the page recover over HTTPS and accept the very same link.
async function afterUpdate(link, host) {
  const previous = join(work, 'previous')
  await stage(previous, [await makeFixture(join(work, 'orbit'), 'orbit')])
  const app = JSON.parse(await readFile(join(previous, 'routes.json'), 'utf8'))['/app.js']
  const raw = await readFile(join(previous, app.file))
  const page = await browser.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/app.js', route => route.fulfill({
    contentType: 'text/javascript', body: app.gzip ? gunzipSync(raw) : raw
  }), { times: 1 })
  const replies = []
  page.on('response', r => {
    if (new URL(r.url()).pathname === '/admit') replies.push(r.status())
  })
  await page.goto(link)
  await page.getByLabel('Your name').fill('Kit')
  const reload = page.waitForEvent('load')
  await Promise.all([reload, button(page, 'Join party').click()])
  await page.getByRole('heading', { name: 'You are invited' }).waitFor()
  assert.equal(new URL(page.url()).hash, '')
  assert.deepEqual(replies, [409])
  assert.equal((await page.context().cookies()).length, 0)
  assert.equal((await internet(host)).guests.length, 0)
  await page.getByText('GameLobby was updated. Press Join party again.').waitFor()
  assert.equal(await page.getByLabel('Your name').inputValue(), 'Kit')
  await button(page, 'Join party').click()
  await page.getByRole('heading', { name: "Morgan's party" }).waitFor()
  assert.deepEqual(replies, [409, 200])
  console.log('PASS  A stale page updated before joining. The original one-use link still worked.')
  return page
}

async function rehearse() {
  const electron = createRequire(resolve('desktop/package.json'))('electron')
  const { certificate, privateKey, spki } = await disposableTLS(full ? 4 : 1)
  const expires = Date.parse(new X509Certificate(certificate).validTo)
  if (full) assert.ok(expires > Date.now() + 190 * 60_000, 'Certificate must cover the last invitation')
  await prepare(certificate)
  checkInterrupted()
  relay = await startOperator(work, operator, key, certificate, privateKey)
  const { origin } = relay
  await mkdir(data)
  await writeFile(join(data, 'internet.json'), JSON.stringify({ origin, key }), { mode: 0o600 })
  process.env.GAMELOBBY_WORK = work
  process.env.GAMELOBBY_COMMAND = JSON.stringify([electron, appDir, '--mute-audio'])
  const { launch, until } = await import('../../desktop/tests/app.mjs')
  checkInterrupted()
  desktop = await launch({ data })
  checkInterrupted()
  await desktop.attach()
  checkInterrupted()
  const host = desktop.page
  let room
  host.on('pageerror', e => errors.push(e.message))
  host.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (typeof payload !== 'string') return
    const event = JSON.parse(payload)
    if (event.type === 'state') room = event.room
  }))
  browser = await chromium.launch({
    channel: testChannel(),
    handleSIGINT: false, handleSIGTERM: false,
    args: [...gameBrowserArgs(), '--no-proxy-server', '--mute-audio', '--ignore-certificate-errors-spki-list=' + spki]
  })
  checkInterrupted()
  console.log('Chrome', browser.version(), values.fixture ? 'test game' : 'Arena')
  await host.getByLabel('Your name').fill('Morgan')
  await button(host, 'Create party').first().click()
  if (!values.fixture) {
    await changeMap(host).click()
    await host.getByRole('dialog').locator('.choice', { hasText: 'Heliostat' }).click()
    await button(host, 'Use this map').click()
    for (const [field, value] of [['Points to win', '20'], ['Time limit', '4']]) {
      const input = host.getByRole('spinbutton', { name: field })
      await input.fill(value)
      await input.press('Enter')
    }
  }
  assert.equal((await internet(host)).state, 'off')
  assert.equal((await host.evaluate(() => window.gamelobby.sharing())).on, false)
  const source = values.fixture ? undefined : await arena(dist)
  const driver = source?.driver

  async function copyLink() {
    assert.ok(Date.now() < expires, 'Test certificate expired before opening sharing')
    await toggle(host).check()
    await button(host, 'Copy one-use link').click()
    await button(host, 'Copied').waitFor()
    const link = await readFile(clipboard, 'utf8')
    await unlink(clipboard)
    assert.ok(new URL(link).origin === origin && /^#guest=[\w-]{43}$/.test(new URL(link).hash))
    return link
  }
  async function invite(name) {
    const link = await copyLink()
    const seat = await visit(browser, link, name, { driver, viewport: { width: 1280, height: 800 } })
    const { page } = seat
    assert.equal(new URL(page.url()).hash, '')
    assert.equal(await page.getByRole('button', { name: 'Create party' }).count(), 0)
    assert.equal((await internet(host)).guests.length, 0)
    await page.getByText(/operator can see names/).waitFor()
    // Keep an actual invitation open through two refused attempts. The small
    // test game can run solo until we end it, with no change to anyone's clock.
    const refused = new Set()
    const attempts = []
    const admission = response => new URL(response.url()).pathname === '/admit'
    function record(response) {
      if (admission(response)) attempts.push(response.status())
    }
    function checkSocket(socket) {
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string') return
        const event = JSON.parse(payload)
        if (event.type === 'error' && event.code === 'in-progress') refused.add(socket)
      })
    }
    if (values.fixture) {
      page.on('response', record)
      page.on('websocket', checkSocket)
      await button(host, 'Launch').click()
      await playing(host)
      assert.equal(room.phase, 'playing')
    }
    await button(page, 'Join party').click()
    if (values.fixture) {
      const waiting = page.getByRole('status').filter({ hasText: 'A round is in progress.' })
      await waiting.waitFor()
      await until('second refusal during the round', () => refused.size >= 2)
      page.off('websocket', checkSocket)
      assert.deepEqual(attempts, [200, 200])
      await waiting.waitFor()
      assert.equal(room.players.length, 1)
      assert.equal(room.phase, 'playing')
      assert.equal(seat.files.length, 0)
      assert.equal(seat.room(), undefined)
      const sharing = await internet(host)
      assert.equal(sharing.links.length, 1)
      assert.equal(sharing.guests.length, 0)
      await button(host, 'End match').click()
      await button(host, 'End for everyone?').click()
      await button(host, 'Launch').waitFor()
    }
    await page.getByRole('heading', { name: "Morgan's party" }).waitFor()
    await host.locator('.board .name', { hasText: name }).waitFor()
    await until('one remote seat', async () => (await internet(host)).guests.length === 1)
    assert.equal((await internet(host)).links.length, 0)
    assert.equal(seat.files.length, 0)
    if (values.fixture) {
      page.off('response', record)
      assert.deepEqual(attempts, [200, 200, 200])
      assert.equal(seat.room().code, room.code)
      assert.equal(room.players.length, 2)
      // Only seating the guest should spend the link. Try it without any cookies.
      const other = await browser.newPage()
      other.on('pageerror', e => errors.push(e.message))
      try {
        await other.goto(link)
        await other.getByLabel('Your name').fill('Jules')
        const [refusal] = await Promise.all([other.waitForResponse(admission), button(other, 'Join party').click()])
        assert.equal(refusal.status(), 409)
        const reply = await refusal.json()
        assert.equal(reply.ok, false)
        assert.equal(reply.reason, 'used')
        await other.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
        assert.equal((await other.context().cookies()).length, 0)
      } finally {
        await other.close()
      }
      assert.equal(room.players.length, 2)
      assert.equal((await internet(host)).guests.length, 1)
      console.log('PASS  A guest waited through a round, joined automatically and used the link exactly once.')
    }
    return seat
  }

  const guest = await invite('River')
  const before = await internet(host)
  if (full) {
    console.log('The full sharing test runs for about three hours. Keep this machine awake.')
  } else {
    // The UI's Renew action appears in the final hour. Exercise the same bridge without moving a clock.
    await host.evaluate(() => window.gamelobby.internet.renew())
    await until('lease renewal', async () => (await internet(host)).until > before.until)
    console.log('PASS  A one-use invitation joined a browser without opening LAN sharing. Renewal kept the guest.')
  }
  await button(host, 'Launch').click()
  if (values.fixture) {
    const tap = guest.page.frameLocator('iframe').locator('body[data-started=true] #tap')
    for (let i = 0; i < 3; i++) await tap.click()
  } else {
    const [game] = await Promise.all([guest.entered('heliostat'), playing(host)])
    assert.equal(guest.room().match.players.length, 2)
    assert.ok(game.info.secure)
    await exercise(guest, game)
  }
  await Promise.all([results(host), results(guest.page)])
  assert.ok(room.result)
  assert.deepEqual(room.result, guest.room().result)
  assert.deepEqual(guest.errors, [])
  assert.ok(guest.files.length)
  console.log('PASS  Both saw the same result and returned to their party.')

  let direct
  if (full) {
    await playThroughExpiry({
      host, browser, guest, room: () => room, internet, copyLink, until, before, game: source.game
    })
  } else {
    guest.files.length = 0
    // A direct guest takes the same route as a LAN friend, entirely on loopback.
    // Removing the relay must leave that player's existing match usable.
    const home = new URL(host.url()).origin
    assert.match(home, /^http:\/\/127\.0\.0\.1:\d+$/)
    direct = await visit(browser, home + '/#join=' + room.code, 'Rowan',
      { driver, viewport: { width: 1280, height: 800 } })
    await host.getByRole('radio', { name: 'Players', exact: true }).check()
    await button(direct.page, 'Join party').click()
    await direct.page.getByRole('heading', { name: "Morgan's party" }).waitFor()
    await host.locator('.board .name', { hasText: direct.name }).waitFor()
    assert.equal((await internet(host)).guests.length, 1)
    assert.equal((await host.evaluate(() => window.gamelobby.sharing())).on, false)
    await button(host, 'Rematch').click()
    await Promise.all([playing(host), playing(guest.page), playing(direct.page)])
    assert.deepEqual(guest.files, [])
    assert.ok(direct.files.length)
    const match = room.match.id
    assert.equal(direct.room().match.id, match)
    assert.equal(guest.room().match.id, match)
    assert.equal(room.match.players.length, 3)
    await button(host, 'Preferences').click()
    await button(host, 'Stop internet sharing').click()
    await button(host, 'Disconnect 1 friend?').click()
    await guest.page.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
    assert.equal((await internet(host)).state, 'off')
    assert.equal(room.phase, 'playing')
    assert.equal(await host.locator('iframe').count(), 1)
    await button(host, 'Close').click()
    await until('direct guest remains', () => direct.room().players.length === 2)
    assert.equal(direct.room().match.id, match)
    if (values.fixture) {
      const frame = direct.page.frameLocator('iframe')
      await frame.locator('body[data-started=true] #tap').click()
      await frame.locator('body[data-score="1"]').waitFor()
    } else await exercise(direct, await direct.entered('heliostat'))
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await button(host, 'Launch').waitFor()
    await direct.page.getByRole('heading', { name: "Morgan's party" }).waitFor()
    assert.equal(direct.room().phase, 'lobby')
    assert.equal(await direct.page.locator('iframe').count(), 0)
    assert.equal(direct.room().code, room.code)
    assert.deepEqual(direct.errors, [])
    console.log('PASS  The relay guest reused both packages. The direct guest kept playing after sharing stopped.')
  }

  const replacement = await afterUpdate(await copyLink(), host)
  await until('replacement joined', async () => (await internet(host)).guests.length === 1)
  // Someone else has opened the invitation in time, but has yet to join.
  const late = await browser.newPage()
  late.on('pageerror', e => errors.push(e.message))
  const decorated = new URL(await copyLink())
  decorated.search = '?source=message'
  await late.goto(decorated.href)
  await late.getByLabel('Your name').fill('Jules')
  await toggle(host).uncheck()
  await replacement.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
  assert.equal(room.phase, 'lobby')
  assert.equal((await internet(host)).state, 'off')
  await button(late, 'Join party').click()
  await late.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
  assert.equal((await late.context().cookies()).length, 0)
  assert.equal(await button(late, 'Join party').count(), 0)
  assert.equal((await internet(host)).guests.length, 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(guest.errors, [])
  if (direct) assert.deepEqual(direct.errors, [])
  console.log('PASS  A late guest saw that the host stopped sharing. No public listener or system trust change.')
}

try {
  await rehearse()
} catch (error) {
  // A browser navigation error could contain a temporary URL. Do not copy it to a test log.
  const message = error instanceof Error ? error.stack : String(error)
  for (const text of [message, ...errors]) console.error(String(text).replace(/[\w-]{43,}/g, '[redacted]'))
  process.exitCode = 1
} finally {
  for (const close of [() => browser?.close(), () => desktop?.stop(), () => relay?.close()]) {
    try { await close() } catch {
      console.error('Could not shut down a test process cleanly.')
      process.exitCode = 1
    }
  }
  if (dirname(await realpath(work)) === root) {
    await rm(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  }
  for (const name of ['SIGINT', 'SIGTERM']) process.off(name, interrupt)
  if (interrupted) process.exitCode = 1
}
