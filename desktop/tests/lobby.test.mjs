import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { alive, launch, lobbyProcess, until, windows } from './app.mjs'

const served = page => page.evaluate(() => fetch('/catalog.json').then(r => r.ok, () => false))

test('uses another port when the preferred one is taken', async t => {
  const other = createServer().listen(0, '127.0.0.1')
  await once(other, 'listening')
  t.after(() => other.close())
  const { port } = other.address()
  const app = await launch({ env: { GAMELOBBY_PORT: String(port), ANNOUNCE: 'console' } })
  t.after(() => app.stop())
  await app.attach()
  assert.notEqual(new URL(app.page.url()).port, String(port))
  assert.equal(await served(app.page), true)
})

test('recovers from crashes, then explains and restarts on request', async t => {
  const app = await launch({ env: { ANNOUNCE: 'message' } })
  t.after(() => app.stop())
  let { page } = await app.attach()
  const home = page.url()
  const [{ id }] = await app.targets()
  await page.evaluate(() => {
    window.kept = true
    window.socket = new WebSocket('ws://' + location.host + '/ws?revision=fixture-1')
    return new Promise(resolve => { socket.onopen = resolve })
  })
  if (windows) await app.reveal()
  let pid
  const crash = async () => {
    pid = await until('a new server', () => { const now = lobbyProcess(app.pid); return now !== pid && now })
    process.kill(pid)
  }
  await crash()
  await until('the lobby to return', () => served(page))
  assert.deepEqual(await page.evaluate(() => [window.kept, socket.readyState, location.href]), [true, 3, home])
  for (let i = 0; i < 3; i++) await crash()
  await until('the status page', async () => (await app.targets()).some(target => target.id === id && target.url.startsWith('data:')))
  // Playwright can wait forever for the game's frame that went down with the server. A new connection sees the page as it is.
  await app.browser.close()
  ;({ page } = await app.attach())
  await page.getByRole('heading', { name: 'GameLobby stopped working' }).waitFor()
  assert.equal(await page.evaluate(() => typeof window.gamelobby), 'undefined')
  await app.photo('stopped.png')
  await page.getByRole('link', { name: 'Restart GameLobby' }).click({ noWaitAfter: true })
  await page.waitForFunction(() => window.gamelobby && window.fromGame)
  assert.equal(await served(page), true)
  // Quitting takes the server along.
  pid = lobbyProcess(app.pid)
  await app.close()
  await app.exited
  await until('the server to stop', () => !alive(pid))
})

test('shows why the lobby cannot start', async t => {
  const app = await launch({ env: { FAIL: 'The <disk> is on fire' } })
  t.after(() => app.stop())
  const { page } = await app.attach()
  await page.getByText('The <disk> is on fire').waitFor()
})

test('explains a page that crashed', async t => {
  const app = await launch()
  t.after(() => app.stop())
  const { page } = await app.attach()
  const debug = await page.context().newCDPSession(page)
  debug.send('Page.crash').catch(() => {})
  await until('the explanation', async () => (await app.targets()).some(t => t.url.startsWith('data:') && t.url.includes('Reason')))
})
