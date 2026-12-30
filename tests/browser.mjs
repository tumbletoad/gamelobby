import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const full = process.argv.includes('--full')
const record = process.argv.includes('--capture')
const service = spawn(process.execPath, ['dist/server.mjs'], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
})
const faults = []
const captures = '.audit/screens'
async function capture(page, name) {
  if (!record) return
  await mkdir(captures, { recursive: true })
  await page.screenshot({path: captures + '/' + name + '.png', fullPage: true})
}
const button = (page, name) => page.getByRole('button', {name, exact: true})
const game = page => page.frameLocator('iframe').locator('#game')

let browser
try {
  const started = once(service.stdout, 'data')
  const died = once(service, 'exit').then(() => { throw Error('Server exited') })
  const [line] = await Promise.race([started, died])
  const base = line.toString().trim().split(/\s+/).at(-1)
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding']
  })
  async function visit(url) {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}})
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => { faults.push(error.message); console.error(error) })
    page.on('console', m => {
      if (m.type() === 'error') { faults.push(m.text()); console.error(m.text()) }
    })
    await page.goto(url)
    return page
  }
  const host = await visit(base)
  await capture(host, 'start')
  await host.getByLabel('Your name').fill('Morgan')
  await button(host, 'Create party').click()
  await host.getByLabel('Invite link').waitFor()
  const invitation = await host.getByLabel('Invite link').inputValue()
  assert.match(invitation, /#join=[A-Z2-9]{8}$/)
  assert.equal(await button(host, 'Launch').isDisabled(), true)
  const guest = await visit(invitation)
  await guest.getByLabel('Your name').fill('River')
  await button(guest, 'Join party').click()
  await host.getByText('River', {exact:true}).first().waitFor()
  await capture(host, 'party')
  await host.getByRole('radio', { name: 'Teams' }).click()
  await guest.locator('.column.blue .name').filter({hasText:'River'}).waitFor()
  await capture(guest, 'teams')
  await button(host, 'Launch').click()
  const inGame = page => page.locator('.bar-score').first().waitFor({timeout: 32000})
  await Promise.all([inGame(host), inGame(guest)])
  const arena = guest.frames().find(f => f.url().endsWith('/arena/'))
  assert.ok(arena)
  assert.equal(await arena.evaluate(() => {
    try { return parent.document.body === null } catch (error) { return error.name }
  }), 'SecurityError')
  await guest.bringToFront()
  await game(guest).click()
  await arena.waitForFunction(() => document.pointerLockElement?.id === 'game')
  await guest.locator('.bar').waitFor({state: 'hidden'})
  await host.locator('.bar-score.blue b').filter({hasText: /^0$/}).waitFor()
  await guest.waitForTimeout(3150)
  await capture(guest, 'arena')
  await guest.mouse.down()
  await host.locator('.bar-score.blue b').filter({hasText: /^1$/}).waitFor()
  await guest.mouse.up()
  console.log('PASS  Invitation, teams, readiness, sandbox, mouse capture and guest elimination on both screens')
  await guest.keyboard.down('w')
  await guest.keyboard.press('Space')
  await guest.keyboard.up('w')
  await arena.evaluate(() => document.exitPointerLock())
  await guest.locator('.bar-score.blue b').filter({hasText: /^1$/}).waitFor()
  if (full) {
    await button(host, 'Rematch').waitFor({timeout: 390000})
    await capture(host, 'results')
    assert.deepEqual(await host.locator('.score:visible').allTextContents(), await guest.locator('.score:visible').allTextContents())
    await button(host, 'Rematch').click()
    await Promise.all([inGame(host), inGame(guest)])
    console.log('PASS  Full round, shared result and rematch')
  }
  await button(host, 'Return to room').click()
  await button(host, 'Launch').waitFor()
  await host.getByRole('radio', { name: 'Free for all' }).click()
  await guest.locator('.column.solo').first().waitFor()
  await button(host, 'Launch').click()
  await Promise.all([inGame(host), inGame(guest)])
  await host.close()
  await button(guest, 'Launch').waitFor()
  assert.equal(await button(guest, 'Launch').isDisabled(), true)
  assert.equal(await guest.locator('iframe').count(), 0)
  assert.deepEqual(faults, [])
  console.log('PASS  Return, FFA launch, interrupted match and host succession')
} catch (error) {
  for (const [i, ctx] of (browser?.contexts() ?? []).entries()) {
    for (const page of ctx.pages()) {
      await capture(page, 'failure-' + i).catch(() => {})
      console.error(await page.locator('body').innerText({timeout: 2000}).catch(() => 'No body'))
    }
  }
  throw error
} finally {
  await browser?.close()
  service.kill()
}
