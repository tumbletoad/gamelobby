// Run with node --import tsx tests/access/browser.ts [chrome|firefox|webkit] [--screenshots].
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { chromium, firefox, webkit, type Page } from 'playwright-core'
import { createAccessPages } from '../../relay/access/service'
import { createAccounts } from '../../relay/accounts/service'
import { testChannel } from '../play/chromium.ts'

const engine = process.argv[2] ?? 'chrome'
const browserType = { chrome: chromium, firefox, webkit }[engine]
if (!browserType) throw new Error('Choose chrome, firefox or webkit.')
const screenshots = process.argv.includes('--screenshots')
if (screenshots && engine === 'webkit') {
  console.log('Skipping WebKit screenshots because Playwright injects an inline style. All CSP checks remain active.')
}
let stage = 'setup'

async function enter(page: Page, value: string) {
  await page.locator('#value:focus:enabled').fill(value)
  await page.keyboard.press('Enter')
}

async function retry(page: Page, value: string, message: string) {
  const positions = () => Promise.all([page.locator('#value').boundingBox(), page.locator('#continue').boundingBox()])
  const before = await positions()
  assert(before.every(Boolean))
  await enter(page, value)
  await page.getByRole('alert').filter({ hasText: message }).waitFor()
  assert.deepEqual(await positions(), before)
}

async function check(page: Page, name: string, editing = false) {
  assert(await page.evaluate(editing => {
    const root = document.documentElement
    const heading = document.querySelector('h1')!
    if (document.querySelector('form')!.hidden) {
      if (document.activeElement !== heading || getComputedStyle(heading).outlineStyle !== 'none' ||
          document.title !== heading.textContent + ' · GameLobby') return false
    } else {
      const warning = document.querySelector('footer')!.getBoundingClientRect()
      const timer = document.getElementById('limit')!
      if (warning.height <= 0 || warning.bottom > root.clientHeight || timer.hidden ||
          timer.getAttribute('aria-live') !== 'off' || !/^\d+ seconds? left$/.test(timer.textContent!) ||
          !document.title.startsWith(heading.textContent!)) return false
      if (!document.activeElement?.getAttribute('aria-describedby')?.includes('rule')) return false
    }
    return root.scrollWidth <= root.clientWidth && !location.hash && !location.search &&
      !sessionStorage.length && !localStorage.length &&
      document.querySelector('input')?.value === (editing ? 'test@localhost' : '') &&
      !/@|fixture password|\d{8}|[\w-]{43}/.test(document.body.innerText.replaceAll('name@example.test', ''))
  }, editing))
  // Even the synthetic input address stays out of saved captures.
  if (screenshots && engine !== 'webkit' && !editing) {
    await page.screenshot({ path: '.audit/access/' + engine + '-' + name + '.png', fullPage: true })
  }
}

async function signIn(page: Page, address: string, mail: string[], mode?: string) {
  await page.getByLabel('Email address').waitFor()
  if (mode) {
    await check(page, mode + '-email')
    // Valid in an HTML email field, outside the operator's mailbox rules.
    await retry(page, 'test@localhost', 'name@example.test')
    await check(page, mode + '-email-retry', true)
    await retry(page, 'test@localhost', 'One try left.')
    await check(page, mode + '-email-last', true)
  }
  const deliveries = mail.length
  await enter(page, address)
  await page.getByLabel('Sign-in code').waitFor()
  assert.equal(mail.length, deliveries + 1)
  const code = mail[deliveries]
  if (mode) {
    assert.equal(await page.locator('#value').getAttribute('title'), 'Enter exactly eight digits.')
    await check(page, mode + '-code')
    const wrong = code === '00000000' ? '11111111' : '00000000'
    for (let i = 1; i <= 4; i++) await retry(page, wrong, i === 4 ? 'One try left.' : 'That code didn’t work.')
    await check(page, mode + '-code-retry')
  }
  await enter(page, code)
}

async function run() {
  const browser = await browserType!.launch({ headless: true, ...(engine === 'chrome' && { channel: testChannel() }) })
  const errors: string[] = []
  const requests = new Set<string>()
  const mail: string[] = []
  const accounts = createAccounts({ deliver: async message => { mail.push(message.code) } })
  const http = createServer()
  const server = {
    id: 'a'.repeat(32), name: 'Server aaaaaa', gameId: 'example', mapId: 'yard', version: '1',
    players: 1, places: 4, space: 63, spectators: 0, accountsOnly: true, password: true
  }
  const life = new AbortController()
  let approved = 0
  let token: string | undefined
  try {
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const address = http.address()
    assert(address && typeof address !== 'string')
    const origin = 'http://127.0.0.1:' + address.port
    const route = origin + '/access'
    const access = createAccessPages({ origin, accounts })
    life.signal.addEventListener('abort', access.close, { once: true })
    http.on('request', (req, res) => {
      requests.add(req.method + ' ' + req.url)
      access.handle(req, res)
    })
    stage = 'JavaScript disabled'
    const simple = await browser.newContext({ javaScriptEnabled: false })
    const basic = await simple.newPage()
    await basic.goto(route)
    const fallback = await basic.locator('body').innerText()
    assert(fallback.includes('JavaScript') && !fallback.includes('Checking'))
    assert(await basic.locator('form').isHidden())
    await simple.close()
    for (const compact of [false, true]) {
      const mode = compact ? 'narrow' : 'regular'
      stage = mode
      const context = await browser.newContext({
        colorScheme: compact ? 'dark' : 'light',
        viewport: compact ? { width: 320, height: 568 } : { width: 920, height: 720 }
      })
      context.setDefaultTimeout(5000)
      context.on('weberror', () => errors.push('script error'))
      await context.exposeFunction('reportAccessViolation', () => { errors.push('CSP violation') })
      await context.addInitScript("addEventListener('securitypolicyviolation', () => reportAccessViolation())")
      await context.addCookies([{ name: 'unrelated', value: 'sample', url: origin }])
      async function open(key: string | undefined, expected = 200) {
        assert(key)
        const page = await context.newPage()
        const [claim] = await Promise.all([
          page.waitForResponse(r => r.url() === route && r.request().method() === 'POST'),
          page.goto(route + '#' + key)
        ])
        assert.equal(claim.status(), expected)
        return page
      }
      const key = access.issue({
        server: { ...server, accountsOnly: !compact }, choice: compact ? 'watch' : 'play', signal: life.signal,
        approve: async (account, password, attempt) => {
          assert(attempt.current())
          if (!compact) assert(accounts.resolve(account))
          else assert.equal(account, undefined)
          if (password !== 'fixture password') return false
          token = account
          approved++
          return true
        }
      })
      const page = await open(key)
      const input = page.locator('#value:focus:enabled')
      if (!compact) await signIn(page, 'visitor@example.invalid', mail, mode)
      await page.getByLabel('Server password').waitFor()
      await input.waitFor()
      await check(page, mode + '-password')
      assert(page.url() === route)
      assert.equal(await input.getAttribute('type'), 'password')
      stage = 'competing tab'
      const rival = await open(key, 410)
      await rival.getByRole('heading', { name: 'This link is no longer active' }).waitFor()
      assert(await rival.locator('form').isHidden())
      await check(rival, mode + '-rejected')
      await rival.close()
      await page.bringToFront()
      stage = mode + ' retry'
      await retry(page, 'wrong', 'Access denied.')
      await check(page, mode + '-retry')
      await retry(page, 'wrong', 'One try left.')
      await check(page, mode + '-last')
      await enter(page, 'fixture password')
      await page.getByRole('heading', { name: 'Visit approved' }).waitFor()
      await page.locator('h1:focus').waitFor()
      assert.equal(approved, compact ? 2 : 1)
      if (token) accounts.handle({ type: 'revoke' }, token)
      await check(page, mode + '-approved')
      assert((await page.locator('#note').innerText()).includes((compact ? 'Watch' : 'Play') + ' on Server aaaaaa'))
      await page.reload()
      await page.getByRole('heading', { name: 'This link is no longer active' }).waitFor()
      await page.getByText('This link was already used', { exact: false }).waitFor()
      await check(page, mode + '-expired')
      await page.close()
      const used = await open(key, 410)
      await used.getByRole('heading', { name: 'This link is no longer active' }).waitFor()
      await used.close()

      for (const allow of [true, false]) {
        stage = mode + (allow ? '-account-approved' : '-account-declined')
        let session: string | undefined
        const accountPage = await open(access.issue({
          server: { ...server, password: false }, choice: 'play', signal: life.signal,
          approve: async (account, password, attempt) => {
            assert(attempt.current() && accounts.resolve(account) && password === undefined)
            session = account
            return allow
          }
        }))
        // A correct fifth code can still be followed by a refusal from the server.
        await signIn(accountPage, stage + '@example.invalid', mail, compact && !allow ? mode : undefined)
        await accountPage.getByRole('heading', { name: allow ? 'Visit approved' : 'Visit declined' }).waitFor()
        assert(session && !!accounts.resolve(session) === allow)
        if (!allow) assert(!(await accountPage.locator('#note').innerText()).includes('No attempts left'))
        if (allow) accounts.handle({ type: 'revoke' }, session)
        await check(accountPage, stage)
        await accountPage.close()
      }
      stage = mode + '-place'
      let tries = 0
      const wait = await open(access.issue({
        server: { ...server, accountsOnly: false }, choice: 'play', signal: life.signal,
        approve: async (_account, password) => {
          assert(tries === 0 ? password === 'fixture password' : password === undefined)
          return ++tries <= 2 ? 'full' as const : tries === 3 ? 'reconnecting' as const : true
        }
      }))
      await wait.getByLabel('Server password').waitFor()
      await enter(wait, 'fixture password')
      const retryPlace = wait.getByRole('button', { name: 'Try again' })
      await wait.getByText('The server is full.', { exact: false }).waitFor()
      assert(await wait.locator('input').isHidden())
      await check(wait, mode + '-full')
      await retryPlace.press('Enter')
      await wait.getByText('The server is still full.', { exact: false }).waitFor()
      await check(wait, mode + '-still-full')
      await retryPlace.press('Enter')
      await wait.getByText('The host is reconnecting.', { exact: false }).waitFor()
      await check(wait, mode + '-reconnecting')
      await retryPlace.press('Enter')
      await wait.getByRole('heading', { name: 'Visit approved' }).waitFor()
      assert.equal(tries, 4)
      await wait.close()
      if (compact) {
        stage = 'cancellation during approval'
        const cancel = new AbortController()
        const events = new EventEmitter()
        const pending = await open(access.issue({
          server: { ...server, accountsOnly: false }, choice: 'watch', signal: cancel.signal,
          approve: async (_account, _password, attempt) => {
            events.emit('checking', attempt)
            await once(attempt.signal, 'abort')
            return attempt.current()
          }
        }))
        await pending.getByLabel('Server password').waitFor()
        const ready = await pending.locator('#continue').boundingBox()
        const [[attempt]] = await Promise.all([
          once(events, 'checking', { signal: AbortSignal.timeout(5000) }),
          pending.getByRole('button', { name: 'Checking…' }).waitFor(),
          enter(pending, 'fixture password')
        ])
        assert.deepEqual(await pending.locator('#continue').boundingBox(), ready)
        assert(attempt.current())
        cancel.abort()
        assert(attempt.signal.aborted && !attempt.current())
        await pending.getByRole('heading', { name: 'This link is no longer active' }).waitFor()
        await check(pending, 'cancelled')
        await pending.close()

        stage = 'changed destination'
        const rotated = new AbortController()
        const changed = await open(access.issue({
          server: { ...server, accountsOnly: false }, choice: 'watch', signal: rotated.signal,
          approve: async () => { rotated.abort('changed'); return false }
        }))
        await changed.getByLabel('Server password').waitFor()
        await enter(changed, 'fixture password')
        await changed.getByRole('heading', { name: 'The server changed' }).waitFor()
        await check(changed, 'changed')
        await changed.close()

        stage = 'local timeout'
        await context.clock.install()
        const idle = await open(access.issue({
          server, choice: 'play', signal: life.signal, approve: async () => false
        }))
        const timer = idle.locator('#limit')
        await timer.waitFor()
        await retry(idle, 'test@localhost', 'name@example.test')
        await context.clock.fastForward(15_000)
        assert(Number.parseInt(await timer.innerText()) <= 75)
        await context.clock.fastForward(75_001)
        await idle.getByRole('heading', { name: 'This link timed out' }).waitFor()
        await check(idle, 'timed-out')
      }
      await context.close()
    }
    stage = 'isolation and CSP'
    assert.equal(mail.length, 5)
    assert.equal(approved, 2)
    assert.deepEqual(errors, [])
    assert(requests.has('POST /access') && requests.has('GET /access'))
    for (const request of requests) assert(['GET /access', 'POST /access'].includes(request))
    console.log(engine, 'passed protected visits, denial, cancellation, timeout, competing tabs, stable retries, focus, isolation and CSP')
  } finally {
    life.abort()
    accounts.close()
    http.close()
    http.closeAllConnections()
    await browser.close()
  }
}

// Playwright errors can include the navigation fragment or form input.
await run().catch(() => {
  console.error('Access browser exercise failed during ' + stage)
  process.exitCode = 1
})
