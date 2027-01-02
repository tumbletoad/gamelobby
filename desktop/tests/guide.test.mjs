import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, root, until, windows } from './app.mjs'

const saved = async app => JSON.parse(await readFile(join(app.data, 'guide.json'), 'utf8').catch(() => 'null'))

test('opens one guide that stands on its own and keeps its place', async t => {
  const data = await mkdtemp(join(root, 'build/test/data-'))
  await writeFile(join(data, 'guide.json'), JSON.stringify({ bounds: { x: 90, y: 80, width: 500, height: 600 }, maximized: false }))
  const app = await launch({ data })
  t.after(() => app.stop())
  const { page } = await app.attach()
  await page.waitForFunction(() => window.fromGame)
  const pages = async () => (await app.targets()).length
  const open = (url = '', name = 'gamelobby-guide') => page.evaluate(([url, name]) => {
    const opened = window.open(url, name, 'popup,width=300,height=300')
    if (opened) window.guide = opened
    return !!opened
  }, [url, name])

  assert.equal(await open('', 'another'), false)
  assert.equal(await open('about:blank', ''), false)
  for (const url of ['https://example.com/', '/', '/play/dummy/plain/', 'data:text/html,hi']) assert.equal(await open(url), false, url)
  assert.equal(await pages(), 1)

  assert.equal(await open(), true)
  await until('the guide', async () => await pages() === 2)
  // The lobby can draw in it. It gets neither the bridge nor Node. The preload takes WebRTC away, so its presence shows that none ran.
  const seen = await page.evaluate(() => {
    guide.document.body.innerHTML = '<button>Guide</button>'
    return { bridge: typeof guide.gamelobby, node: typeof guide.require + typeof guide.process, preload: typeof guide.RTCPeerConnection,
      size: [guide.outerWidth, guide.outerHeight], place: [guide.screenX, guide.screenY] }
  })
  assert.deepEqual(seen, { bridge: 'undefined', node: 'undefinedundefined', preload: 'function', size: [500, 600], place: [90, 80] })

  // It opens nothing and goes nowhere. Asking again brings no second one.
  assert.deepEqual(await page.evaluate(() => [guide.open('about:blank'), guide.open('', 'gamelobby-other'), guide.open('https://example.com/')]), [null, null, null])
  await page.evaluate(() => { const first = guide; window.open('', 'gamelobby-guide'); window.same = first === guide })
  for (const url of ['https://example.com/', page.url(), '/play/dummy/plain/']) await page.evaluate(url => { guide.location.href = url }, url)
  await page.waitForTimeout(500)
  assert.equal(await pages(), 2)
  assert.equal(await page.evaluate(() => guide.document.body.textContent), 'Guide')

  // A round in fullscreen leaves it where it is.
  if (windows) {
    const full = () => page.evaluate(() => innerWidth === screen.width && innerHeight === screen.height)
    await page.evaluate(() => gamelobby.setPlaying(true, true))
    await until('fullscreen', full)
    assert.deepEqual(await page.evaluate(() => [guide.closed, guide.outerWidth, guide.outerHeight, guide.screenX, guide.screenY, guide.document.body.textContent]),
      [false, 500, 600, 90, 80, 'Guide'])
    await page.evaluate(() => gamelobby.setPlaying(false, false))
    await until('a window', async () => !await full())
  }

  await page.evaluate(() => guide.resizeTo(640, 700))
  await until('the new size', () => page.evaluate(() => guide.outerWidth === 640 && guide.outerHeight === 700))
  await page.evaluate(() => guide.close())
  await until('it to close', async () => await pages() === 1)
  await until('its place', async () => (await saved(app))?.bounds.width === 640)

  // It comes back where it was, and a page that starts over takes it along.
  assert.equal(await open(), true)
  assert.deepEqual(await page.evaluate(() => [guide.outerWidth, guide.outerHeight]), [640, 700])
  await page.reload()
  await until('it to close', async () => await pages() === 1)

  // Closing the lobby closes the guide and the app.
  assert.equal(await open(), true)
  await page.evaluate(() => guide.resizeTo(520, 610))
  await until('the new size', () => page.evaluate(() => guide.outerWidth === 520))
  await app.quit()
  const { bounds } = await saved(app)
  assert.deepEqual([bounds.width, bounds.height], [520, 610])
})
