// Run with node --import tsx tests/hosting/launcher-browser.ts [chrome|firefox|webkit].
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium, firefox, webkit, type Page } from 'playwright-core'
import { testChannel } from '../play/chromium.ts'
import { localCommunity } from '../../scripts/community'
import { stage } from '../../scripts/stage'
import { createParty, enterName, openGame } from '../app/steps'
import { makeFixture } from '../packages/fixture'

const engine = process.argv[2] ?? 'chrome'
const browserType = { chrome: chromium, firefox, webkit }[engine]
if (!browserType) throw new Error('Choose chrome, firefox or webkit.')

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name, exact: true })
const playing = (page: Page, map: string) => page.frameLocator('iframe')
  .locator('body[data-started="true"][data-map="' + map + '"]').waitFor({ timeout: 22_000 })

async function stayInRound(page: Page, expected: string, other: string) {
  const prompts: string[] = []
  await page.bringToFront()
  page.on('dialog', dialog => {
    prompts.push(dialog.type())
    void dialog.dismiss()
  })
  for (const hash of [other, '#join=ABC']) {
    await page.evaluate(value => new Promise<void>(resolve => {
      window.addEventListener('hashchange', () => resolve(), { once: true })
      location.hash = value
    }), hash)
    assert.deepEqual(prompts, ['confirm'])
    assert(await page.evaluate(() => location.hash) === expected)
    await playing(page, 'relay')
  }
}

test(engine + ' lists a checked rotation, runs two maps and restores the visiting party', { timeout: 85_000 }, async () => {
  const audit = join(import.meta.dirname, '../../.audit')
  await mkdir(audit, { recursive: true })
  const root = await mkdtemp(join(audit, 'visit-'))
  let trial: Awaited<ReturnType<typeof localCommunity>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  let step = 'checking the release'
  try {
    await stage(join(root, 'dist'), [await makeFixture(join(root, 'game'))])
    trial = await localCommunity(root)
    const { origin } = trial
    const response = await fetch(origin + '/catalog.json')
    await response.arrayBuffer()
    const operator = response.headers.get('GameLobby-Operator')
    assert(operator && operator !== origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(operator))
    const password = randomBytes(18).toString('hex')
    let failed = false
    step = 'starting the browser'
    browser = await browserType!.launch({ headless: true, ...(engine === 'chrome' && { channel: testChannel() }) })
    async function party(name: string) {
      const context = await browser!.newContext()
      context.setDefaultTimeout(7500)
      context.on('weberror', () => { failed = true })
      const page = await context.newPage()
      page.on('websocket', socket => {
        const check = ({ payload }: { payload: string | Buffer }) => { if (payload.includes(password)) failed = true }
        socket.on('framereceived', check)
        socket.on('framesent', check)
      })
      await page.goto(origin)
      await enterName(page, name)
      await createParty(page, 'Signal')
      await heading(page, 'Your party').waitFor()
      const link = await page.getByLabel('Invite link').inputValue()
      assert(link.startsWith(origin + '/#join='))
      return { page, link }
    }

    step = 'building the rotation'
    const { page: owner, link } = await party('Morgan')
    await openGame(owner, 'Signal')
    await button(owner, 'Add Double to the queue').click()
    await owner.locator('.rail .party').click()
    await owner.getByRole('region', { name: 'Up next' }).getByText('Double', { exact: true }).waitFor()
    step = 'approving in the host process'
    const rotation = trial.prepare(new URL(link).hash.slice('#join='.length))
    assert(rotation)
    const end = await rotation.publish(password)
    assert(end && !end.aborted)
    step = 'checking the old invitation'
    await heading(owner, 'Your server').waitFor()
    assert(!owner.url().includes('#join='))
    step = 'checking the order of the rotation'
    const order = owner.getByRole('region', { name: 'Rotation' }).getByRole('listitem')
    assert.equal(await order.count(), 2)
    assert((await order.first().innerText()).includes('Relay'))

    step = 'joining with a separate private party'
    const { page: guest, link: home } = await party('River')
    await button(guest, 'Servers').click()
    await button(guest, /^Join Server /).click()
    step = 'approving in a separate tab'
    const [access] = await Promise.all([guest.context().waitForEvent('page'), button(guest, 'Enter password').click()])
    try {
      const field = access.getByLabel('Server password')
      await field.waitFor()
      assert(access.url() === operator + '/access')
      await field.fill(password)
      await field.press('Enter')
      await heading(access, 'Visit approved').waitFor()
    } finally { await access.close() }
    step = 'checking membership'
    await heading(guest, /^Server [a-f0-9]{6}$/).waitFor()
    await owner.getByRole('region', { name: 'On this server' }).getByText('River', { exact: true }).waitFor()
    const listedMap = () => guest.evaluate(async () => {
      const response = await fetch('/servers?gameId=signal', { credentials: 'omit' })
      const { servers } = await response.json()
      return servers[0].mapId
    })
    assert.equal(await listedMap(), 'relay')

    step = 'starting Relay'
    await button(owner, 'Launch').click()
    await Promise.all([owner, guest].map(page => playing(page, 'relay')))
    // Cancelling a different invitation or opening a broken one should restore only a valid private party.
    const other = ['#join=ABCDEFGH', '#join=HGFEDCBA', '#join=BCDEFGHJ'].find(hash =>
      hash !== new URL(link).hash && hash !== new URL(home).hash)!
    step = 'keeping the owner on the server'
    await stayInRound(owner, '', other)
    step = 'keeping the visiting party invitation'
    await stayInRound(guest, new URL(home).hash, other)
    step = 'finishing Relay'
    const tap = guest.frameLocator('iframe').getByText('Tap', { exact: true })
    for (let i = 0; i < 3; i++) await tap.click()
    await heading(guest, 'You win').waitFor()
    await heading(owner, 'River wins').waitFor()
    step = 'listing Double as soon as Relay ends'
    assert.equal(await listedMap(), 'double')
    step = 'advancing to Double without another launch'
    await Promise.all([owner, guest].map(page => playing(page, 'double')))
    step = 'finishing Double'
    await tap.click()
    await tap.click()
    // Double awards the win to a team. Check it against the scoring player's group on both screens.
    const winner = heading(guest, /^(Sun|Moon) wins$/)
    const title = await winner.innerText()
    for (const page of [owner, guest]) {
      await heading(page, title).waitFor()
      const team = page.getByRole('table', { name: 'Scores' }).getByRole('rowgroup').filter({ hasText: 'River' })
      await team.getByRole('rowheader', { name: title.split(' ')[0], exact: true }).waitFor()
      await team.getByRole('row', { name: /River/ }).getByRole('cell', { name: '4', exact: true }).waitFor()
    }
    await button(guest, 'Back to party').waitFor()
    step = 'listing Relay as soon as Double ends'
    assert.equal(await listedMap(), 'relay')
    step = 'closing the rotation with a visitor still present'
    await button(owner, 'Close server').click()
    await button(owner, 'Close it for everyone?').press('Enter')
    step = 'recovering the invitation'
    await guest.getByRole('heading', { name: 'Your party', level: 1, exact: true }).waitFor()
    assert(await guest.getByLabel('Invite link').inputValue() === home)
    assert(end.aborted && !failed)
  } catch {
    // Omit invitation links, page content and approval URLs, even on timeout.
    throw new Error('Local rotation failed while ' + step)
  } finally {
    try { await browser?.close() }
    finally {
      try { await trial?.close() }
      finally { await rm(root, { recursive: true, force: true }) }
    }
  }
})
