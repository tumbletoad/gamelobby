// Renders every state of the interface at several window sizes and checks what a screenshot cannot prove.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { engine, launch } from './browser.mjs'

const root = new URL('../../', import.meta.url)
const shots = new URL(engine === 'chromium' ? '.audit/app/' : `.audit/app-${engine}/`, root)
const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7).split(',')
await mkdir(shots, { recursive: true })
const { outputFiles } = await build({
  entryPoints: [new URL('tests/app/gallery.ts', root).pathname.replace(/^\/(\w:)/, '$1')],
  bundle: true, write: false, outdir: 'out', format: 'esm', target: 'es2022'
})
const text = kind => outputFiles.find(file => file.path.endsWith(kind)).text
const axe = await readFile(new URL('node_modules/axe-core/axe.min.js', root), 'utf8')
const html = (await readFile(new URL('web/index.html', root), 'utf8'))
const files = { '/': ['text/html', html], '/app.js': ['text/javascript', text('.js')], '/app.css': ['text/css', text('.css')] }
const server = createServer((request, response) => {
  const file = files[new URL(request.url, 'http://x').pathname]
  response.writeHead(file ? 200 : 404, { 'content-type': file?.[0] ?? 'text/plain' }).end(file?.[1])
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

/** Scrolls through the page the way a player would and keeps the worst of what it sees. */
function measure() {
  const dialog = document.querySelector('dialog[open]')
  const scope = dialog ?? document.body
  const scrollers = [...scope.querySelectorAll('*')].filter(node =>
    node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY))
  const shown = node => {
    let box = node.getBoundingClientRect()
    let [left, top, right, bottom] = [Math.max(0, box.left), Math.max(0, box.top), Math.min(innerWidth, box.right), Math.min(innerHeight, box.bottom)]
    // An open dialog sits above the page, so nothing outside it cuts it off.
    for (let parent = node.parentElement; parent && node !== dialog; parent = parent === dialog ? null : parent.parentElement) {
      if (getComputedStyle(parent).overflow === 'visible') continue
      box = parent.getBoundingClientRect()
      ;[left, top, right, bottom] = [Math.max(left, box.left), Math.max(top, box.top), Math.min(right, box.right), Math.min(bottom, box.bottom)]
    }
    return Math.max(0, right - left) * Math.max(0, bottom - top)
  }
  const images = [...scope.querySelectorAll('img')]
  const covered = () => images.reduce((sum, image) => sum + shown(image), 0) / (innerWidth * innerHeight)
  let art = covered()
  for (const scroller of scrollers) {
    const from = scroller.scrollTop
    for (let y = 0; y <= scroller.scrollHeight - scroller.clientHeight; y += 40) {
      scroller.scrollTop = y
      art = Math.max(art, covered())
    }
    scroller.scrollTop = from
  }
  const lost = [...scope.querySelectorAll('button, input:not([aria-hidden]), select, h1, h2, h3, progress, li, .entries :is(h3, h4, kbd, dd), .unit:not(:empty), .tally b')].filter(node => {
    // The match bar drops its title when teams or a question need the room. An open game and an entry of a guide can be taller than the window, and their parts are checked.
    if (!node.checkVisibility({ visibilityProperty: true }) || node.matches('.matchbar h1, .game.open, .entries li')) return false
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const box = node.getBoundingClientRect()
    return box.top < -1 || box.left < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 || !shown(node)
  }).map(node => node.getAttribute('aria-label') || node.textContent || node.id || node.closest('label')?.textContent || node.outerHTML)
  for (const unit of scope.querySelectorAll('.setting .unit')) {
    if (unit.getBoundingClientRect().right > unit.closest('.setting').getBoundingClientRect().right + 1) lost.push('all of ' + unit.textContent)
  }
  for (const unit of scope.querySelectorAll('.setting .unit')) {
    if (unit.getBoundingClientRect().height > 24) lost.push(unit.textContent + ' on one line')
  }
  for (const text of scope.querySelectorAll('p:not(.sr)')) {
    if (text.checkVisibility() && text.scrollWidth > text.clientWidth + 1) lost.push('the end of ' + text.textContent)
  }
  for (const download of scope.querySelectorAll('.stage .ahead')) {
    if (download.checkVisibility() && download.getBoundingClientRect().right > download.closest('.stage').getBoundingClientRect().right + 1)
      lost.push('the name of the download')
  }
  // A row of the library keeps the name of its game and the facts about its maps.
  for (const text of scope.querySelectorAll('.title h3 button, .map > div')) {
    const { width } = text.getBoundingClientRect()
    if (text.checkVisibility() && width < Math.min(text.matches('div') ? 110 : 120, text.scrollWidth - 1)) lost.push('enough of ' + text.textContent)
  }
  for (const row of scope.querySelectorAll('.map, .line')) {
    const boxes = [...row.children].filter(node => node.checkVisibility()).map(node => node.getBoundingClientRect()).filter(box => box.width > 1)
    if (boxes.some((a, i) => boxes.some((b, j) => i < j && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 3 && b.bottom > a.top + 3))) lost.push('a clear row for ' + row.textContent)
  }
  for (const size of scope.querySelectorAll('.map .size > span:not(.sr)')) {
    const text = document.createRange()
    text.selectNodeContents(size)
    if (size.checkVisibility() && text.getBoundingClientRect().right > size.parentElement.getBoundingClientRect().right + 1) lost.push('the size ' + size.textContent)
  }
  // What a key does has room for its words, and the page beside a guide is not under it.
  for (const text of scope.querySelectorAll('.guide dd')) if (text.clientWidth < 100) lost.push('the words of ' + text.textContent)
  const guide = scope.querySelector('.guide-panel')?.getBoundingClientRect()
  for (const node of guide ? scope.querySelectorAll('.content, .loading, .launch .button') : []) {
    if (node.checkVisibility({ visibilityProperty: true }) && node.getBoundingClientRect().right > guide.left + 1) lost.push(`${node.className} beside the guide`)
  }
  // A name keeps enough letters to tell people apart, and a bot is always marked as one.
  for (const name of scope.querySelectorAll('.tally .name, .scores tbody:has(.self) tr:not(.team) th span')) {
    if (name.checkVisibility() && name.getBoundingClientRect().width < Math.min(38, name.scrollWidth - 1)) lost.push('enough of ' + name.textContent)
  }
  for (const mark of scope.querySelectorAll('.tally small, .scores th small')) {
    const frame = mark.closest('th, .report').getBoundingClientRect(), box = mark.getBoundingClientRect()
    if (mark.checkVisibility({ visibilityProperty: true }) && (box.width < 10 || box.right > frame.right + 1 || box.left < frame.left - 1)) lost.push('the bot mark')
  }
  const parts = [...scope.querySelectorAll('.tally > *, .matchbar > :not(.report)')].filter(node =>
    node.checkVisibility({ visibilityProperty: true }) && node.getBoundingClientRect().width > 1).map(node => [node, node.getBoundingClientRect()])
  for (const [i, [one, a]] of parts.entries()) for (const [other, b] of parts.slice(i + 1)) {
    if (a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1) lost.push(`${one.textContent} apart from ${other.textContent}`)
  }
  for (const row of scope.querySelectorAll('.setting')) {
    const boxes = [...row.querySelectorAll(':scope > div:first-child > *, :scope > :not(div:first-child)')].map(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return node.matches('label, span, p') && !node.matches('.number') ? range.getBoundingClientRect() : node.getBoundingClientRect()
    })
    if (boxes.some((a, i) => boxes.some((b, j) => i < j && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1))) {
      lost.push('a clear row for ' + row.textContent)
    }
  }
  // Cards beside each other keep every line of one kind level.
  const cards = [...scope.querySelectorAll('.tile')].map(card => [card.offsetTop, [...card.querySelectorAll('h3, p, .star')].map(line => Math.round(line.getBoundingClientRect().top))])
  if (cards.some(([top, lines]) => cards.some(([other, others]) => top === other && String(lines) !== String(others)))) lost.push('the cards level')
  // The tabs look alike and stand in one line. Only Settings may keep its distance.
  const tabs = [...scope.querySelectorAll('.rail button:not(.crew)')].map(tab => [tab, ...[tab, tab.querySelector('.icon'), tab.querySelector('span')].map(part => part.getBoundingClientRect())])
  const across = tabs.length > 1 && tabs[0][1].top === tabs[1][1].top
  if (tabs.some(([, box, icon, text]) => Math.abs(box.height - tabs[0][1].height) > 0.5 || Math.abs(icon.top - box.top - tabs[0][2].top + tabs[0][1].top) > 0.5 ||
    Math.abs(text.top - icon.bottom - tabs[0][3].top + tabs[0][2].bottom) > 0.5) ||
    tabs.slice(1).some(([tab, box], i) => across ? Math.abs(box.top - tabs[0][1].top) > 0.5 : !tab.matches('.settings') && Math.abs(box.top - tabs[i][1].bottom - 4) > 0.5)) lost.push('the tabs alike')
  // The last row of a result comes out from under the launch bar.
  const last = scope.querySelector('.scores tbody:last-child tr:last-child')
  if (last) {
    last.scrollIntoView({ block: 'end' })
    const { top, bottom } = last.getBoundingClientRect(), frame = last.closest('.scroll').getBoundingClientRect()
    if (bottom > frame.bottom + 1 || top < frame.top - 1) lost.push('the last row of the result')
  }
  for (const scroller of scrollers) scroller.scrollTop = 0
  // Every number of a result is on the page, with its whole heading.
  for (const cell of scope.querySelectorAll('.scores :is(th, td)')) {
    const box = cell.getBoundingClientRect(), frame = cell.closest('.scores').getBoundingClientRect()
    if (cell.closest('.stacked thead') || cell.matches('.team td:empty')) continue
    if (!cell.textContent || !cell.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || box.width < 2 || box.height < 2 || (box.right > frame.right + 1 || box.left < frame.left - 1 ||
      (!cell.matches('[scope^=row]') && cell.scrollWidth > cell.clientWidth + 1))) lost.push('the result ' + cell.textContent)
  }
  // What stands beside Launch has words, and the end of sharing has its time.
  for (const said of scope.querySelectorAll('.launch .state > p:not(.missing, .uneven), .notice p')) if (!said.textContent.trim()) lost.push('the words of a message')
  for (const ending of scope.querySelectorAll('.launch .ending')) if (!/^Internet sharing ends at \d\d:\d\d\. /.test(ending.textContent)) lost.push('the time sharing ends')
  const ends = [...scope.querySelectorAll('.scores tbody td:last-child')].map(cell => cell.getBoundingClientRect().right)
  if (ends.length && Math.max(...ends) < scope.querySelector('.scores').getBoundingClientRect().right - 12) lost.push('the scores at the edge')
  // Whoever returns from a round sees that there is a result without scrolling. A party without a game has to pick one first.
  const table = !document.querySelector('.ideas') && document.querySelector('.stacked tbody tr, .scores:not(.stacked) thead'), footer = document.querySelector('.launch')
  if (table && footer && table.getBoundingClientRect().bottom > footer.getBoundingClientRect().top + 1) lost.push('the result without scrolling')
  const content = document.querySelector('.scroll, .loading') ?? document.documentElement
  return { art, lost, wide: Math.max(content.scrollWidth - content.clientWidth, document.documentElement.scrollWidth - innerWidth) }
}

const sizes = { desktop: [1280, 800], minimum: [720, 540], wide: [2560, 1300], phone: [390, 844],
  // 1280 by 720 at 200% zoom
  zoomed: [640, 360],
  // Two columns with little room, only for tables, the library and controls.
  laptop: [960, 640], window: [1080, 690], beside: [1124, 800], narrow: [320, 640],
  // The smallest window of the guide at 200% zoom.
  least: [180, 200] }
/** What somebody on an open server never sees, because its host refuses it. */
const refused = 'Create party, Play next, Add to queue, Change map, Change game or map, Change mode, Skip, Invite, Ready, Sit out, Wait for a place'.split(', ')
/** Presses that an open server takes in its own way, and the last thing the lobby hears. */
const presses = { 'server-seated': [['Watch'], { type: 'spectate', spectating: true, expected: 'q0' }], 'library-visiting': [['Stop'], { type: 'return' }], 'server-playing-players': [['Block River', 'Block River?'], { type: 'remove', playerId: 'p1' }] }
const browser = await launch()
const faults = []
try {
  const names = only ?? await everyState()
  const runs = Object.entries(sizes).flatMap(([size, box]) => ['light', 'dark'].map(theme => [size, box, theme]))
  // Three pages at a time keep the memory of a whole run modest.
  await Promise.all(Array.from({ length: 3 }, async () => { for (let run; run = runs.shift();) await look(run) }))
  async function everyState() {
    const page = await browser.newPage()
    await page.goto(base)
    const names = await page.evaluate(() => window.names)
    await page.close()
    return names
  }
  async function look([size, [width, height], theme]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme })
    page.on('pageerror', error => faults.push(`${size}: ${error.message}`))
    for (const name of names) {
      if (['laptop', 'window'].includes(size) && !/^(results|library|guide)/.test(name) || size === 'least' && !name.startsWith('guide-page') || size === 'beside' && !name.startsWith('library') || size === 'narrow' && !/^(library|controls|match-controls)/.test(name)) continue
      // Some states have a second view behind a button.
      const second = { 'modes-default': 'Change map', 'modes-fallback': 'Change map', 'party-teams': 'Change map', 'party-alone': 'Change map', 'party-shelf': 'Change game or map', 'match-names': 'Leave', 'match-four': 'Leave', 'match-bots': 'End match', 'match-duel': 'End match', 'match-unsaved': 'Preferences', 'match-controls': 'Preferences', 'match-internet': 'Preferences', 'server-playing': 'Players', 'server-refused': 'Players' }[name]
      for (const press of second ? ['', second] : ['']) {
        const label = `${name}${press ? '-' + press.split(' ')[0].toLowerCase() : ''}-${size}${theme === 'dark' ? '-dark' : ''}`
        await page.goto(`${base}?state=${name}&theme=${theme}`)
        // The download shows once the storage has answered, and takes the most room. The desktop app has every file already.
        // The page of the guide has no party, and in a narrow window the guide covers it.
        if (await page.evaluate(() => globalThis.fetches && document.querySelector('.stage')?.checkVisibility({ visibilityProperty: true }))) {
          await page.locator('.stage .ahead button').waitFor({ timeout: 8000 }).catch(() => faults.push(`${label}: never shows the download`))
        }
        if (press) await page.getByRole('button', { name: press, exact: true }).click()
        await page.evaluate(() => Promise.all([...document.images].map(image => {
          image.loading = 'eager' // WebKit never settles decode() for a lazy image out of view.
          return image.decode().catch(() => {})
        })))
        await page.screenshot({ path: new URL(`${label}.png`, shots).pathname.replace(/^\/(\w:)/, '$1') })
        // The weapons, and what only one game has, stand at the end of its page.
        if (/^controls-(game|defaults)$/.test(name)) {
          await page.locator('.tuning').evaluate(group => group.scrollIntoView({ block: 'end' }))
          await page.screenshot({ path: new URL(`${name}-end-${size}${theme === 'dark' ? '-dark' : ''}.png`, shots).pathname.replace(/^\/(\w:)/, '$1') })
        }
        const { art, wide, lost } = await page.evaluate(measure)
        if (art >= 0.5) faults.push(`${label}: artwork covers ${Math.round(art * 100)}% of the window`)
        if (wide > 0) faults.push(`${label}: scrolls sideways by ${wide}px`)
        for (const name of lost) faults.push(`${label}: cannot reach ${name}`)
        if (name === 'internet-ending' && !await page.locator('.launch .ending').count()) faults.push(`${label}: never says that sharing ends`)
        if (name === 'library-saving-failed' && !await page.getByRole('button', { name: /^Try again/ }).count()) faults.push(`${label}: offers no second try`)
        if (/^library.*-open$/.test(name) && !await page.locator('.opened').count()) faults.push(`${label}: nothing is open`)
        if (name === 'loading-paused') {
          const [bars, start] = [await page.locator('progress').count(), await page.getByRole('button', { name: 'Start game', exact: true }).isEnabled()]
          if (bars || !start) faults.push(`${label}: does not simply ask`)
        } else if (name.startsWith('loading')) {
          const value = await page.locator('.loading > progress').getAttribute('value')
          const expected = { loading: '42', 'loading-desktop': '42', 'loading-preparing': '42', 'loading-unmeasured': null, 'loading-last': '100' }[name]
          if (value !== expected) faults.push(`${label}: the bar stands at ${value} instead of ${expected}`)
        }
        const totals = { 'results-teams': ['Floods 61', 'Floods 100'], 'results-rotated': ['Floods 61', 'Floods 100'] }[name]
        if (totals) {
          const found = await page.locator('.scores .team td').allTextContents()
          if (String(found) !== String(totals)) faults.push(`${label}: the teams have ${found}`)
        }
        if (name.startsWith('results')) {
          const spans = await page.locator('.scores tr').evaluateAll(rows => rows.map(row => [...row.cells].reduce((sum, cell) => sum + (cell.colSpan === Number(cell.getAttribute('aria-colspan') ?? 1) ? cell.colSpan : NaN), 0)))
          if (new Set(spans).size !== 1 || !spans[0]) faults.push(`${label}: the rows have ${spans} columns`)
          // The map of the last round needs no introduction in a low window. Another map does.
          const about = await page.locator('.stage .about').isVisible(), low = size === 'window' && name !== 'results-rotated'
          if (['window', 'desktop'].includes(size) && about === low) faults.push(`${label}: ${low ? 'repeats' : 'misses'} the description of the map`)
          const place = () => page.locator('.board .segments').evaluate(node => { const { x, y, width } = node.getBoundingClientRect(); return [x, y, x + width] })
          const before = await place()
          await page.getByRole('radio', { name: 'Players' }).check()
          const after = await place()
          // The bold label of the other choice is a fraction of a pixel wider.
          if (after.some((edge, index) => Math.abs(edge - before[index]) > 1)) faults.push(`${label}: the switch moves from ${before} to ${after}`)
          await page.getByRole('radio', { name: 'Last round' }).check()
        }
        if (name === 'servers' && !await page.locator('.server.full', { hasText: /, 63 / }).getByText('Full', { exact: true }).count()) faults.push(`${label}: promises a place in a full room`)
        if (name === 'servers-incompatible' && await page.locator('.server').count()) faults.push(`${label}: shows incompatible servers`)
        if (name === 'servers-trouble' && !await page.getByText('Showing the previous list.').count()) faults.push(`${label}: presents old places as current`)
        // Everyone answers about one server of one game, so both are there in full.
        if (/^visit-(asked|password|full|ready|failed|failed-leader|pass|away|away-leader|sign-in)$/.test(name)) {
          const cut = await page.locator('.visit .server .title').evaluate(title => [...title.querySelectorAll('h3, span')].filter(part => {
            const { top, right, bottom, height } = part.getBoundingClientRect(), box = part.parentElement.getBoundingClientRect()
            return !height || top < box.top - 1 || bottom > box.bottom + 1 || right > box.right + 1 || part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== 'inline'
          }).map(part => part.textContent))
          const words = await page.locator('.visit .server .title').innerText()
          if (cut.length || !/Arena/.test(words) || !/Server /.test(words)) faults.push(`${label}: does not say which server, ${cut.join(', ') || words.replaceAll('\n', ' ')}`)
        }
        if (/^server-|-visiting$/.test(name)) {
          if (name === 'server-watcher-lost' && !await page.getByText('Reconnecting to the server.').count()) faults.push(`${label}: reserves a place for a spectator`)
          if (name === 'server-watcher' && !await page.getByText('Join again to play.').count()) faults.push(`${label}: visitor cannot tell how to play`)
          if (name === 'server-reserve') {
            await page.getByRole('button', { name: 'Join next round' }).click()
            const [, command] = await page.evaluate(() => window.calls.at(-1))
            if (command.type !== 'seat' || !command.seated || !command.wait || !command.expected) faults.push(`${label}: does not ask for a place`)
          }
          for (const button of refused) if (await page.getByRole('button', { name: button, exact: true }).count()) faults.push(`${label}: offers ${button}`)
          const said = { 'server-blind': 'Nobody can watch this game.', 'server-refused-players': 'could not block', 'settings-visiting': 'the name you came with' }[name + (press && '-' + press.toLowerCase())]
          if (said && !await page.getByText(said).count()) faults.push(`${label}: never says ${said}`)
          if (name === 'server-watcher' && await page.getByRole('button', { name: /^(Join|Take a place|Wait for a place|Sit out)/ }).count()) faults.push(`${label}: offers a place`)
          if (await page.locator('.sides option[value=""]').count()) faults.push(`${label}: takes a place away`)
          if (/your party|in party/i.test(await page.locator('body').innerText())) faults.push(`${label}: calls strangers a party`)
        }
        const [steps, heard] = presses[name + (press && '-' + press.toLowerCase())] ?? []
        for (const button of steps ?? []) await page.getByRole('button', { name: button, exact: true }).click()
        const last = steps && await page.evaluate(() => window.calls.at(-1))
        if (steps && JSON.stringify(last) !== JSON.stringify(['send', heard])) faults.push(`${label}: sends ${JSON.stringify(last)}`)
        await page.evaluate(axe)
        const { violations } = await page.evaluate(() => globalThis.axe.run({ runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] }))
        for (const { id, nodes } of violations) faults.push(`${label}: ${id}: ${nodes.map(node => node.target.join(' ')).slice(0, 3).join(', ')}`)
      }
    }
    await page.close()
  }
} finally {
  await browser.close()
  server.close()
}
if (faults.length) console.error([...new Set(faults)].join('\n'))
assert.equal(faults.length, 0, 'the gallery has faults')
console.log('PASS  Every state fits, reads and keeps artwork under half the window')
