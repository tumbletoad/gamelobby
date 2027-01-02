// Run with node --import tsx tests/hosting/launcher-browser.ts [chrome|firefox|webkit] [--accounts] [--screenshots].
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, firefox, webkit, type Locator, type Page } from 'playwright-core'
import { settingsPath } from '../../shared/accounts'
import { localCommunity } from '../../scripts/community'
import { stage } from '../../scripts/stage'
import { createParty, enterName, openGame, toPage } from '../app/steps'
import { makeFixture } from '../packages/fixture'
import { testChannel } from '../play/chromium.ts'

const engine = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'chrome'
const accounts = process.argv.includes('--accounts')
const browserType = { chrome: chromium, firefox, webkit }[engine]
if (!browserType) throw new Error('Choose chrome, firefox or webkit.')

const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name, exact: true })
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

async function capture(view: Locator, name: string) {
  if (process.argv.includes('--screenshots') && engine !== 'webkit') {
    await view.screenshot({ path: '.audit/trial/' + engine + '-' + name + '.png' })
  }
}

const address = 'player@example.test'
const visitor = 'visitor@example.test'

async function signIn(page: Page, codes: string[], email: string, first = false) {
  await toPage(page, 'settings')
  if (first) {
    await button(page, 'General').click()
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'Dark' }).check()
  }
  await button(page, 'Account').click()
  const account = page.getByRole('region', { name: 'Account' })
  const toggle = account.getByRole('switch', { name: 'Sync settings on this device' })
  const status = (text: string) => account.getByRole('status').filter({ hasText: text }).waitFor()
  await account.getByText('The trial sends no mail.', { exact: false }).waitFor()
  if (first) await capture(account, 'account')
  const before = codes.length
  await account.getByLabel('Email address').fill(email)
  await button(account, 'Ask for a code').click()
  const field = account.getByLabel('Code', { exact: true })
  await field.waitFor()
  assert.equal(codes.length, before + 1)
  await field.fill(codes[before])
  await button(account, 'Sign in').click()
  await toggle.waitFor()
  assert(!await toggle.isChecked())
  return { account, toggle, status }
}

async function sync(page: Page, codes: string[], first: boolean) {
  const { account, toggle, status } = await signIn(page, codes, address, first)
  const theme = () => page.evaluate(() => JSON.parse(localStorage.getItem('gamelobby.profile')!).theme)
  if (!first) assert.notEqual(await theme(), 'dark')
  await toggle.click()
  await status('This device and your account differ.')
  if (!first) {
    assert.notEqual(await theme(), 'dark')
    await capture(account, 'choices')
  }
  await account.getByRole('group', { name: 'Theme', exact: true })
    .getByRole('radio', { name: first ? /^This device/ : /^My account/ }).check()
  await button(account, 'Keep this').click()
  await status('This device and your account are the same.')
  assert.equal(await theme(), 'dark')
  if (!first) {
    await button(account, 'Erase').click()
    await button(account, 'Erase them now?').click()
    await status('Your account stores no settings any more.')
    assert.equal(await theme(), 'dark')
    assert(!await toggle.isChecked())
  }
  await button(account, 'Sign out').click()
  await status('You are signed out.')
  await toPage(page, 'party')
}

async function approveAccount(access: Page, codes: string[]) {
  const fits = async () => assert(await access.evaluate(() => {
    const root = document.documentElement
    const warning = document.querySelector('footer')!.getBoundingClientRect()
    return root.scrollWidth <= root.clientWidth && warning.height > 0 && warning.bottom <= root.clientHeight &&
      document.activeElement === document.querySelector('input') && !sessionStorage.length && !localStorage.length
  }))
  const email = access.getByLabel('Email address')
  await email.waitFor()
  await capture(access.locator('main'), 'visit')
  await access.setViewportSize({ width: 320, height: 568 })
  await access.emulateMedia({ colorScheme: 'dark' })
  await fits()
  const before = codes.length
  await email.fill('visitor@other.test')
  await email.press('Enter')
  await access.getByRole('alert').filter({ hasText: '@example.test' }).waitFor()
  assert(await email.inputValue() === 'visitor@other.test' && codes.length === before)
  await fits()
  await email.fill(visitor)
  await email.press('Enter')
  const digits = access.getByLabel('Sign-in code')
  await access.getByText('Enter the eight digits shown in the trial terminal.').waitFor()
  await access.getByText('After 3 codes, wait 15 minutes. Codes for Settings count too.', { exact: false }).waitFor()
  assert.equal(codes.length, before + 1)
  await fits()
  await capture(access.locator('main'), 'code')
  await digits.fill(codes[before] === '00000000' ? '11111111' : '00000000')
  await digits.press('Enter')
  await access.getByRole('alert').filter({ hasText: 'That code didn’t work.' }).waitFor()
  await fits()
  assert(!await digits.inputValue())
  await capture(access.locator('main'), 'retry')
  await digits.fill(codes[before])
  await digits.press('Enter')
}

test(engine + (accounts ? ' syncs two profiles and checks an account-only rotation' : ' checks a password rotation') +
    ', runs two maps and restores the visiting party', { timeout: accounts ? 110_000 : 85_000 }, async () => {
  const audit = join(import.meta.dirname, '../../.audit')
  await mkdir(audit, { recursive: true })
  const root = await mkdtemp(join(audit, 'visit-'))
  let trial: Awaited<ReturnType<typeof localCommunity>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  let step = 'checking the release'
  try {
    await stage(join(root, 'dist'), [await makeFixture(join(root, 'game'))])
    const codes: string[] = []
    trial = await localCommunity(root, accounts ? digits => { codes.push(digits) } : undefined)
    const { origin } = trial
    const response = await fetch(origin + '/catalog.json')
    await response.arrayBuffer()
    const operator = response.headers.get('GameLobby-Operator')
    assert(operator && operator !== origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(operator))
    const password = randomBytes(18).toString('hex')
    let failed = false
    const privateData = (text: string) => [address, visitor, password, ...codes].some(secret => text.includes(secret))
    step = 'starting the browser'
    browser = await browserType!.launch({ headless: true, ...(engine === 'chrome' && { channel: testChannel() }) })
    async function party(name: string) {
      const context = await browser!.newContext()
      context.setDefaultTimeout(7500)
      context.on('weberror', () => { failed = true })
      const page = await context.newPage()
      page.on('websocket', socket => {
        const check = ({ payload }: { payload: string | Buffer }) => { if (privateData(payload.toString())) failed = true }
        socket.on('framereceived', check)
        socket.on('framesent', check)
      })
      context.on('request', request => { if (privateData(request.url())) failed = true })
      context.on('console', message => { if (privateData(message.text())) failed = true })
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
    if (accounts) {
      step = 'saving the first profile’s choices'
      await sync(owner, codes, true)
    }
    await openGame(owner, 'Signal')
    await button(owner, 'Add Double to the queue').click()
    await owner.locator('.rail .party').click()
    await owner.getByRole('region', { name: 'Up next' }).getByText('Double', { exact: true }).waitFor()
    step = 'approving in the host process'
    const rotation = trial.prepare(new URL(link).hash.slice('#join='.length))
    assert(rotation)
    const end = await rotation.publish(accounts ? undefined : password)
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
    if (accounts) {
      step = 'keeping a Settings session for the visiting account'
      await signIn(guest, codes, visitor)
      await toPage(guest, 'party')
      // Settings and approval use the same one-code-per-minute budget.
      await delay(60_000)
    }
    await button(guest, 'Servers').click()
    await button(guest, /^Join Server /).click()
    step = 'approving in a separate tab'
    const [access] = await Promise.all([guest.context().waitForEvent('page'), button(guest, accounts ? 'Sign in' : 'Enter password').click()])
    try {
      if (accounts) {
        step = 'checking a trial address and signing in at the operator'
        await approveAccount(access, codes)
      } else {
        const field = access.getByLabel('Server password')
        await field.fill(password)
        await field.press('Enter')
      }
      assert(access.url() === operator + '/access')
      await heading(access, 'Visit approved').waitFor()
      if (accounts) await capture(access.locator('main'), 'approved')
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
    if (accounts) {
      step = 'reading settings with the same account after the visit ends'
      await toPage(guest, 'settings')
      await button(guest, 'Account').click()
      const account = guest.getByRole('region', { name: 'Account' })
      const toggle = account.getByRole('switch', { name: 'Sync settings on this device' })
      assert(!await toggle.isChecked())
      const [read] = await Promise.all([
        guest.waitForResponse(response => response.url() === origin + settingsPath),
        toggle.click()
      ])
      assert(read.ok() && (await read.json()).type === 'settings')
      await button(account, 'Sign out').click()
      await account.getByRole('status').filter({ hasText: 'You are signed out.' }).waitFor()
      await toPage(guest, 'party')
      step = 'syncing the second profile and erasing the account copy'
      await sync(guest, codes, false)
      for (const page of [owner, guest]) {
        assert(!privateData(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))))
      }
    }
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
