import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { launch, root, until, windows } from './app.mjs'

const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

let app, page, home
before(async () => {
  const data = await mkdtemp(join(root, 'build/test/data-'))
  await writeFile(join(data, 'window.json'), JSON.stringify({
    bounds: { x: 90000, y: 90000, width: 900, height: 620 }, maximized: false, theme: 'light' }))
  app = await (await launch({ data })).attach()
  page = app.page
  home = page.url()
  await page.waitForFunction(() => window.fromGame)
})
after(() => app?.stop())

test('loads its own page with WebGPU and a frozen bridge', async () => {
  assert.match(home, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const seen = await page.evaluate(async () => ({
    secure: isSecureContext, gpu: !!await navigator.gpu?.requestAdapter(), node: typeof require + typeof process,
    frozen: Object.isFrozen(gamelobby), platform: gamelobby.platform, version: gamelobby.version,
    worker: await (await fetch('/worker')).text(), width: innerWidth, onScreen: screenX < 90000
  }))
  assert.match(seen.worker, /^worker read \d+ bytes$/)
  assert.deepEqual({ ...seen, worker: '' }, { secure: true, gpu: true, node: 'undefinedundefined', frozen: true,
    platform: process.platform, version, worker: '', width: 900, onScreen: true })
})

test('gives the game frame nothing', async () => {
  assert.deepEqual(await page.evaluate(() => fromGame),
    { bridge: 'undefined', origin: 'null', node: 'undefinedundefined', popup: 'null', socket: 'refused' })
  // Never open a connection here to prove it works: that makes Windows ask about its firewall.
  // A blank frame inside the game keeps WebRTC, which the README states. It never gets the bridge.
  await page.frames()[1].evaluate(() => { document.body.append(document.createElement('iframe')) })
  const has = names => names.filter(name => name in globalThis)
  assert.deepEqual(await page.evaluate(has, ['RTCPeerConnection', 'webkitRTCPeerConnection']), [])
  assert.deepEqual(await page.frames()[1].evaluate(has, ['RTCPeerConnection', 'webkitRTCPeerConnection', 'gamelobby']), [])
  assert.equal(page.frames().length, 3)
  assert.deepEqual(await page.frames()[2].evaluate(has, ['gamelobby', 'require', 'process']), [])
  const transport = await page.frames()[1].evaluate(async () => {
    // Nothing listens there, so only the policy's own report proves who refused.
    const blocked = new Promise(resolve => addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective), { once: true }))
    const link = new WebTransport('https://127.0.0.1:9/')
    link.closed.catch(() => {})
    link.ready.catch(() => {})
    return Promise.race([blocked, new Promise(resolve => setTimeout(resolve, 3000, 'not by policy'))])
  })
  assert.equal(transport, 'connect-src')
})

test('refuses navigation, popups, foreign requests and permissions', async () => {
  const count = app.browser.contexts()[0].pages().length
  for (const url of ['https://example.com/', '/play/dummy/plain/', 'file:///C:/', 'data:text/html,hi', 'http://localhost:1/']) {
    await page.evaluate(target => { location.href = target }, url)
  }
  await page.frames()[1].evaluate(() => { location.href = 'https://example.com/' })
  const seen = await page.evaluate(async () => ({
    popup: window.open('https://example.com/'), blank: window.open('about:blank'),
    foreign: await fetch('https://example.com/').then(() => 'loaded', () => 'refused'),
    notify: await Notification.requestPermission(),
    location: (await navigator.permissions.query({ name: 'geolocation' })).state,
    clipboard: await navigator.clipboard.readText().then(() => 'read', () => 'refused')
  }))
  assert.deepEqual(seen, { popup: null, blank: null, foreign: 'refused', notify: 'denied', location: 'denied', clipboard: 'refused' })
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(page.url(), home)
  // The page's own policy replaces a game that tries to leave with an empty document.
  assert.doesNotMatch(page.frames()[1].url(), /example/)
  assert.equal(app.browser.contexts()[0].pages().length, count)
})

test('checks bridge arguments', async () => {
  const refused = await page.evaluate(async () => {
    const tries = [() => gamelobby.setSharing('yes'), () => gamelobby.resolveInvite(5), () => gamelobby.copy({}), () => gamelobby.copy('x'.repeat(5000))]
    const results = []
    for (const go of tries) results.push(await go().then(() => 'accepted', () => 'refused'))
    gamelobby.setTheme('pink')
    gamelobby.setPlaying('a', 'b')
    return results
  })
  assert.deepEqual(refused, ['refused', 'refused', 'refused', 'refused'])
})

test('keeps the buttons of the window as high as the bar of the page', async () => {
  const height = () => page.evaluate(() => navigator.windowControlsOverlay?.getTitlebarAreaRect().height)
  if (!await height()) return // Only Windows and Linux draw them over the page.
  assert.equal(await height(), 48)
  for (const bar of [64, 96, 36]) {
    await page.evaluate(bar => gamelobby.setBar(bar), bar)
    await until('a bar of ' + bar, async () => await height() === bar)
  }
  await page.evaluate(() => { for (const bar of [0, -48, 35, 97, 1e9, 40.5, NaN, '64', null, undefined, {}]) gamelobby.setBar(bar) })
  await page.evaluate(() => gamelobby.sharing())
  assert.equal(await height(), 36)
  // A page that loads again starts with the usual bar.
  await page.reload()
  await until('the usual bar', async () => await height() === 48)
  await page.waitForFunction(() => window.fromGame)
})

test('follows the theme', async () => {
  const dark = () => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
  assert.equal(await dark(), false)
  if (windows) await app.reveal()
  await app.photo('light.png')
  await page.evaluate(() => gamelobby.setTheme('dark'))
  await until('the dark theme', dark)
  await app.photo('dark.png')
})

test('a second start ends cleanly and leaves the first running', async () => {
  const second = await launch({ data: app.data })
  assert.equal(await second.exited, 0)
  await second.stop(true)
  assert.equal(await page.evaluate(() => 1 + 1), 2)
})

test('remembers the window and theme', async () => {
  await app.quit()
  const saved = JSON.parse(await readFile(join(app.data, 'window.json'), 'utf8'))
  assert.equal(saved.theme, 'dark')
  assert.equal(saved.maximized, false)
  assert.deepEqual([saved.bounds.width, saved.bounds.height], [900, 620])
})
