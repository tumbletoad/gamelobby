// Headless check with two independent sessions. Only the empty account page is stubbed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { testChannel } from '../play/chromium'
import { listenAccounts } from '../../relay/accounts/http'
import type { accountClient, Pending, Session } from '../../web/network/accounts'

declare global {
  interface Window {
    accounts: { accountClient: typeof accountClient }
    challenge: Pending
    signedIn: Session
  }
}

test('two isolated tabs sign in and revoke independently without browser storage', { timeout: 30_000 }, async t => {
  const mail: string[] = []
  const { origin, close } = await listenAccounts({
    deliver: async message => { mail.push(message.code) }, sync: { games: [], fields: {} }
  })
  t.after(close)
  const bundle = await build({
    entryPoints: ['web/network/accounts.ts'], bundle: true, globalName: 'accounts', write: false
  })
  const browser = await chromium.launch({ channel: testChannel(), headless: true, args: ['--disable-gpu'] })
  t.after(() => browser.close())
  async function visit(name: string) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(origin)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const state = await page.evaluate(async name => {
      const client = window.accounts.accountClient(location.origin, { games: [], fields: {} })
      const pending = await client.request(name + '@example.invalid')
      if (pending.type === 'pending') window.challenge = pending
      return pending.type
    }, name)
    assert.equal(state, 'pending')
    return page
  }
  const a = await visit('a')
  const b = await visit('b')
  for (const [index, page] of [a, b].entries()) {
    const state = await page.evaluate(async code => {
      const result = await window.challenge.verify(code)
      if (result.type === 'session') window.signedIn = result
      return result.type
    }, mail[index])
    assert.equal(state, 'session')
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
    assert.equal((await page.context().cookies()).length, 0)
  }
  assert.deepEqual(await a.evaluate(() => window.signedIn.updateSettings(0, { theme: 'dark' })),
    { type: 'settings', version: 1, preferences: { theme: 'dark' } })
  assert.deepEqual(await b.evaluate(() => window.signedIn.readSettings()),
    { type: 'settings', version: 0, preferences: {} })
  assert.deepEqual(await a.evaluate(() => window.signedIn.eraseSettings(1)),
    { type: 'settings', version: 2, preferences: {} })
  assert.equal((await a.evaluate(() => window.signedIn.revoke())).type, 'revoked')
  assert.equal((await b.evaluate(() => window.signedIn.status())).type, 'active')
  assert.equal((await b.evaluate(() => window.signedIn.revoke())).type, 'revoked')
})
