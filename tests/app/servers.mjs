// The list of open servers, with a real lobby and the service that keeps the list. The app itself has no list of its own yet.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { listenDirectory } from '../../relay/directory/service.ts'
import { engine, launch } from './browser.mjs'
import { tuned } from './fixtures.ts'

const root = join(import.meta.dirname, '../..'), catalog = { ...tuned, revision: 'a'.repeat(64) }, [game] = catalog.games
const { outputFiles } = await build({ stdin: { contents: `
  import { h, render } from 'preact'
  import { Lobby } from './web/lobby'
  import { App } from './web/ui/app'
  ${['styles', 'library', 'cards', 'guide', 'documents', 'detail', 'controls'].map(name => `import './web/ui/${name}.css'`).join('\n')}
  const draw = () => render(h(App, { lobby, state: lobby.state }), document.getElementById('app'))
  const lobby = new Lobby(await (await fetch('/list.json')).json(), () => queueMicrotask(draw), undefined, false, location.origin)
  draw()`, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, outdir: 'out', format: 'esm', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact' })
const built = kind => outputFiles.find(({ path }) => path.endsWith(kind)).text
const list = await listenDirectory({ catalog, approve: () => undefined })
for (const [n, more] of [{}, { players: 8 }, { password: true, accountsOnly: true }, { spectators: 12 }, { players: 1 }].entries()) {
  const map = game.maps[n % game.maps.length]
  list.open(new AbortController().signal, { public: true, revision: catalog.revision, server: { gameId: game.id, mapId: map.id, version: game.version, players: 3, places: 8, space: 40, spectators: 0, password: false, accountsOnly: false, ...more } })
}
const files = { '/': ['text/html', await readFile(join(root, 'web/index.html'), 'utf8')], '/app.js': ['text/javascript', built('.js')], '/app.css': ['text/css', built('.css')], '/list.json': ['application/json', JSON.stringify(catalog)] }
const server = createServer(async (request, response) => {
  if (request.url.startsWith('/servers?')) {
    const answer = await fetch(list.origin + request.url)
    return response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') }).end(Buffer.from(await answer.arrayBuffer()))
  }
  const file = files[request.url]
  response.writeHead(file ? 200 : 404, { 'content-type': file?.[0] ?? 'text/plain' }).end(file?.[1])
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}/`, browser = await launch()
const tab = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
const open = async (options, scale = 100, touchscreen = false) => {
  const context = await browser.newContext({ reducedMotion: 'reduce', ...options })
  // A device with a touchscreen whose player uses the mouse. A test browser with touch has no mouse at all.
  if (touchscreen) await context.addInitScript(() => {
    const ask = window.matchMedia.bind(window)
    window.matchMedia = query => ask(query === '(any-pointer: coarse)' ? 'all' : query)
  })
  await context.addInitScript(scale => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', scale })), scale)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(base)
  await page.locator('h1').waitFor()
  return page
}
const button = (on, name) => on.getByRole('button', { name, exact: true })
const at = page => page.evaluate(() => (document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || '').trim())
async function reach(page, name, key) {
  for (let i = 0; i < 80 && await at(page) !== name; i++) await page.keyboard.press(key)
  assert.equal(await at(page), name)
}
try {
  // From the tab of a game to its servers and back, without a mouse.
  {
    const page = await open({ viewport: { width: 1920, height: 1032 } }), tabs = page.locator('.documents'), find = 'Find open servers'
    for (const [name, width, height] of [['Floating', 1600, 900], ['Page', 1600, 900], ['Panel', 1920, 1032], ['', 390, 844]]) {
      const where = name || 'a small window'
      await page.setViewportSize({ width, height })
      await page.locator('.rail .games').click()
      await page.locator('.library .game h3 button', { hasText: game.name }).first().click()
      await tabs.locator('.game-page').waitFor()
      if (name) await button(tabs, name).click()
      await reach(page, find, tab)
      await page.keyboard.press('Enter')
      await page.locator('#servers-title:focus').waitFor()
      await page.locator('.server').nth(4).waitFor()
      assert.equal(await tabs.count(), name === 'Panel' ? 1 : 0, `what covers the servers makes way in ${where}`)
      assert.equal(await page.getByRole('combobox', { name: 'Game' }).inputValue(), game.id)
      await reach(page, `Back to ${game.name}`, tab.replace('Tab', 'Shift+Tab'))
      await page.keyboard.press('Enter')
      await tabs.locator('.game-page').waitFor()
      await page.waitForFunction(name => document.activeElement?.textContent?.trim() === name, find)
      assert.match(await page.locator('.rail [aria-current]').getAttribute('class'), /games/, `the library is behind it again in ${where}`)
      await page.keyboard.press('Escape')
      await tabs.waitFor({ state: 'detached' })
    }
    await page.locator('.rail .servers').click()
    await page.locator('.server').first().waitFor()
    assert.equal(await page.locator('.return').count(), 0, 'the rail has no way back')
    // Keep the keyboard in the list while a refresh is pending and after a filter is cleared.
    const refresh = button(page, 'Refresh'), status = page.locator('.browse [role=status]')
    await status.filter({ hasText: '5 servers' }).waitFor()
    let resume
    const held = new Promise(done => { resume = done })
    await page.route(/\/servers\?/, async route => {
      const response = await route.fetch(), data = await response.json()
      data.servers = data.servers.filter(server => server.password)
      await held
      await route.fulfill({ response, json: data })
    }, { times: 1 })
    try {
      await Promise.all([page.waitForRequest(/\/servers\?/), refresh.press('Enter')])
      assert.equal(await refresh.evaluate(button => button === document.activeElement), true, 'Refresh keeps focus while busy')
      assert.equal(await status.innerText(), 'Refreshing servers')
      assert.equal(await refresh.getAttribute('aria-disabled'), 'true')
    } finally { resume() }
    await page.locator('.server').nth(1).waitFor({ state: 'detached' })
    assert.equal(await at(page), 'Refresh')
    assert.equal(await status.innerText(), '1 server')
    await page.getByRole('checkbox', { name: 'No password' }).check()
    await button(page, 'Show all servers').press('Enter')
    await page.locator('.server').waitFor()
    assert.equal(await at(page), 'Open servers', 'clearing filters returns focus to the list')
    await page.context().close()
  }
  // Rows stay low in any window with room, and nothing in them runs into each other.
  for (const [width, height, high] of [[2560, 1440, 76], [1920, 1032, 76], [1280, 800, 76], [1024, 700, 76], [390, 844, 120], [320, 568, 180]]) {
    const page = await open({ viewport: { width, height } })
    await page.locator('.rail .servers').click()
    await page.locator('.server').nth(4).waitFor()
    const faults = await page.evaluate(high => [...document.querySelectorAll('.server')].flatMap(row => {
      const unit = parseFloat(getComputedStyle(document.documentElement).fontSize) / 16, box = row.getBoundingClientRect(), said = []
      const parts = [...row.querySelectorAll('.title, .needs, .places, .free, .button')].filter(part => part.textContent).map(part => part.getBoundingClientRect())
      if (box.height > high * unit) said.push(`${row.textContent} is ${Math.round(box.height / unit)} high`)
      if (parts.some(part => part.right > box.right + 1 || part.bottom > box.bottom + 1)) said.push(`${row.textContent} runs out of its row`)
      if (parts.some((a, i) => parts.some((b, j) => i < j && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1))) said.push(`${row.textContent} overlaps`)
      return said
    }), high)
    assert.deepEqual(faults, [], `at ${width}`)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scrolling at ${width}`)
    await page.context().close()
  }
  // The five tabs beside the page stay whole in every low window, whatever the scale. They scroll only where a finger needs more height than there is.
  let scrolled = 0
  for (const [scale, kind, text = 16] of [[75, 'mouse'], [100, 'mouse'], [125, 'mouse'], [75, 'laptop'], ...engine === 'chromium' ? [[75, 'mouse', 14], [75, 'laptop', 12]] : [], ...engine === 'firefox' ? [] : [[75, 'finger'], [100, 'finger']]]) {
    const page = await open({ viewport: { width: 680, height: 480 }, ...kind === 'finger' && { hasTouch: true, isMobile: true } }, scale, kind === 'laptop')
    // The size that somebody gave all text in their browser.
    if (text !== 16) await (await page.context().newCDPSession(page)).send('Page.setFontSizes', { fontSizes: { standard: text, fixed: text } })
    // As on a server with company, where the words of this tab are the longest.
    await page.locator('.rail .party').evaluate(tab => { tab.querySelector('span').textContent = 'Joined'; tab.insertAdjacentHTML('beforeend', '<b>5</b>') })
    for (let height = 480; height >= 130; height -= 5) {
      await page.setViewportSize({ width: 680, height })
      const seen = await page.locator('.rail').evaluate(async rail => {
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
        const unit = parseFloat(getComputedStyle(document.documentElement).fontSize), lost = [], { left, top: edge } = rail.getBoundingClientRect(), frame = { left, top: edge, right: left + rail.clientWidth, bottom: edge + rail.clientHeight }, tabs = [...rail.querySelectorAll('button')]
        const scrolls = rail.scrollHeight - rail.clientHeight > 1
        let before = -Infinity
        for (const tab of tabs) {
          tab.scrollIntoView({ block: 'nearest' })
          const box = tab.getBoundingClientRect(), top = box.top + rail.scrollTop, icon = tab.querySelector('.icon')
          if (box.top < frame.top - 1 || box.bottom > frame.bottom + 1 || box.bottom > innerHeight + 1 || box.left < frame.left - 1 || box.right > frame.right + 1) lost.push(tab.textContent)
          if (icon.checkVisibility() !== innerHeight / unit >= 22.5) lost.push('the icon of ' + tab.textContent)
          for (const part of tab.querySelectorAll('span, b, .icon')) {
            const inner = part.getBoundingClientRect()
            if (part.checkVisibility() && (inner.top < box.top - 1 || inner.bottom > box.bottom + 1 || inner.left < box.left - 1 || inner.right > box.right + 1)) lost.push(`${part.textContent || 'the icon'} in ${tab.textContent}`)
          }
          if (top < before) lost.push('the place of ' + tab.textContent)
          before = top + box.height
        }
        rail.scrollTop = 0
        return { tabs: tabs.length, unit, high: innerHeight / unit, lost, scrolls, can: getComputedStyle(rail).overflowY, finger: 'finger' in document.documentElement.dataset, touch: 'touch' in document.documentElement.dataset }
      })
      const what = `680 x ${height} at ${scale}% with a ${kind} and ${text}px text, ${seen.high.toFixed(2)} rem high`
      assert.deepEqual([seen.tabs, seen.finger, seen.touch, seen.lost], [5, kind === 'finger', kind !== 'mouse', []], what)
      const room = Math.max(100, Math.floor(20 * Math.min(680 / 320, height / 360) * 16 / text) * 5)
      assert.equal(Math.round(seen.unit / text * 100), Math.min(scale, room), `the scale of ${what}`)
      if (seen.scrolls) {
        assert.ok(kind === 'finger' || seen.high < 15, `the tabs scroll in ${what}`)
        assert.equal(seen.can, 'auto', what)
        scrolled++
      }
    }
    await page.context().close()
  }
  if (engine !== 'firefox') assert.ok(scrolled, 'somewhere a finger has to scroll')
  // A finger finds every control, also at the smallest scale.
  for (const width of engine === 'firefox' ? [] : [1280, 390]) {
    const page = await open({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true }, 75)
    await page.locator('.rail .servers').tap()
    await page.locator('.server').first().waitFor()
    const small = await page.locator('.servers :is(button, select, .check)').evaluateAll(all => all.map(node => [node.textContent, node.getBoundingClientRect()]).filter(([, { width, height }]) => width < 43.5 || height < 43.5).map(([text, { width, height }]) => `${text} ${width} x ${height}`))
    assert.deepEqual(small, [], `at ${width}`)
    await page.context().close()
  }
  console.log('Open servers: the way there and back, every width and a finger.')
} finally {
  await browser.close()
  server.close()
  await list.close()
}
