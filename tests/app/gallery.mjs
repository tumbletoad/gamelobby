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
  // What lies over the page hides it as a dialog does. In the place of the page or beside it, the rest of the window still counts.
  const scope = dialog ?? document.querySelector('.documents[data-at=window], .documents[data-at=whole]') ?? document.body
  /** A length of the interface at 100%. On a large screen it is larger. */
  const size = length => length * parseFloat(getComputedStyle(document.documentElement).fontSize) / 16
  const lost = []
  /** Where the text itself is, also when its box cuts it off. */
  const written = node => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect() }
  // Before anything scrolls: the bar of a round shows every digit, and the mark of a bot.
  for (const text of document.querySelectorAll('.matchbar .tally :is(b, small, .initial)')) {
    const report = text.closest('.report').getBoundingClientRect(), box = written(text)
    if (dialog || !text.checkVisibility({ visibilityProperty: true })) continue
    // A line has empty room above and below its letters.
    const empty = box.height * 0.15
    if (box.left < report.left - 1 || box.right > report.right + 1 || box.top + empty < report.top - 1 || box.bottom - empty > report.bottom + 1 || box.right > innerWidth) lost.push(`all of ${text.textContent} in the bar`)
  }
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
  // A wide screen shows the map, the places, what comes next and the party at once.
  const whole = innerWidth >= size(2000) && !dialog && document.querySelector('.main > .stage')?.checkVisibility() ? ['.stage', '.board', '.queue', '.members'].map(name => document.querySelector(name)).filter(Boolean) : []
  const bar = document.querySelector('.launch')?.getBoundingClientRect().top
  const away = whole.filter(part => part.getBoundingClientRect().top > bar - size(120)).map(part => part.className + ' without scrolling')
  if (whole.length && document.querySelector('.columns').clientWidth < document.querySelector('.content').clientWidth * 0.9) away.push('the width in use')
  // There it has the edges of the library, also in the launch bar. The keyboard goes down one column after the other, as the eye does.
  const columns = document.querySelector('.columns'), page = columns?.closest('.content')
  if (columns?.checkVisibility() && innerWidth >= size(2000) && !dialog && page.clientWidth >= size(1856)) {
    const { left, right } = page.getBoundingClientRect(), ends = [columns, document.querySelector('.launch > .state'), document.querySelector('.launch > .row')].map(part => part.getBoundingClientRect())
    if ([ends[0].left - left, ends[1].left - left, right - ends[0].right, right - ends[2].right].some(edge => Math.abs(edge - size(20)) > 2)) away.push('the edges of the library')
    const stops = [...columns.querySelectorAll('a[href], button, input, select, ul[tabindex]')].filter(node => node.checkVisibility()).map(node => node.closest('.columns section:not(section section)'))
    const order = [...new Set(stops)].map(part => [part.className, part.getBoundingClientRect()])
    for (const [i, [name, box]] of order.entries()) {
      const before = order[i - 1]
      if (before && (box.left < before[1].left - 1 || Math.abs(box.left - before[1].left) <= 1 && box.top < before[1].top)) away.push(`${name} after ${before[0]} with the keyboard`)
    }
    const setup = columns.querySelector('.setup'), board = columns.querySelector('.board')
    for (const group of setup?.querySelectorAll('section') ?? []) if (group.getClientRects().length > 1) away.push('one column for ' + (group.getAttribute('aria-label') || group.className))
    if (setup && Math.abs(setup.getBoundingClientRect().left - board.getBoundingClientRect().left) > 1) away.push('the settings below the players')
  }
  const images = [...scope.querySelectorAll('img')].filter(image => image.checkVisibility({ visibilityProperty: true }))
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
  lost.push(...[...scope.querySelectorAll('button, input:not([aria-hidden]), select, h1, h2, h3, progress, li, .entries :is(h3, h4, kbd, dd), .unit:not(:empty), .tally b')].filter(node => {
    // The match bar drops its title when teams or a question need the room. A large card, a map and an entry of a guide can be taller than the window, and their parts are checked.
    if (!node.checkVisibility({ visibilityProperty: true }) || node.matches('.matchbar h1, .game.large, .map, .entries li')) return false
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const box = node.getBoundingClientRect()
    // What a key does can be a few lines more than the smallest window has. Then it scrolls, and only its sides have to fit.
    if (node.matches('.entries dd') && box.height > scrollers.reduce((least, one) => one.contains(node) ? Math.min(least, one.clientHeight) : least, innerHeight)) {
      const ends = ['start', 'end'].map(block => { node.scrollIntoView({ block }); const { top, bottom } = node.getBoundingClientRect(); return block === 'start' ? top >= -1 && top < innerHeight - 10 : bottom <= innerHeight + 1 && bottom > 10 })
      return ends.includes(false) || box.left < -1 || box.right > innerWidth + 1
    }
    return box.top < -1 || box.left < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 || !shown(node)
  }).map(node => node.getAttribute('aria-label') || node.textContent || node.id || node.closest('label')?.textContent || node.outerHTML))
  for (const unit of scope.querySelectorAll('.setting .unit')) {
    if (unit.getBoundingClientRect().right > unit.closest('.setting').getBoundingClientRect().right + 1) lost.push('all of ' + unit.textContent)
  }
  for (const unit of scope.querySelectorAll('.setting .unit')) {
    if (unit.getBoundingClientRect().height > size(24)) lost.push(unit.textContent + ' on one line')
  }
  for (const key of scope.querySelectorAll('.cell .key')) if (key.checkVisibility() && key.scrollWidth > key.clientWidth + 1) lost.push('the whole key ' + key.textContent)
  for (const text of scope.querySelectorAll('p:not(.sr)')) {
    if (text.checkVisibility() && text.scrollWidth > text.clientWidth + 1) lost.push('the end of ' + text.textContent)
  }
  for (const download of scope.querySelectorAll('.stage .ahead')) {
    if (download.checkVisibility() && download.getBoundingClientRect().right > download.closest('.stage').getBoundingClientRect().right + 1)
      lost.push('the name of the download')
  }
  // A card keeps the name of its game and the facts about its maps.
  for (const text of scope.querySelectorAll('.face h3 button, .map > div')) {
    const { width } = text.getBoundingClientRect()
    if (text.checkVisibility() && width < Math.min(size(text.matches('div') ? 110 : 120), text.scrollWidth - 1)) lost.push('enough of ' + text.textContent)
  }
  for (const row of scope.querySelectorAll('.map, .face')) {
    const boxes = [...row.children].filter(node => node.checkVisibility()).map(node => node.getBoundingClientRect()).filter(box => box.width > 1)
    if (boxes.some((a, i) => boxes.some((b, j) => i < j && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 3 && b.bottom > a.top + 3))) lost.push('a clear row for ' + row.textContent)
  }
  for (const fact of scope.querySelectorAll('.face :is(.fact, .marks)')) {
    const box = fact.getBoundingClientRect(), row = fact.parentElement.getBoundingClientRect()
    if (fact.checkVisibility() && (box.right > row.right + 1 || box.bottom > row.bottom + 1)) lost.push('all of ' + (fact.textContent || fact.getAttribute('aria-label')))
  }
  for (const words of scope.querySelectorAll('.map .size > span:not(.sr)')) {
    const text = document.createRange()
    text.selectNodeContents(words)
    if (words.checkVisibility() && text.getBoundingClientRect().right > words.parentElement.getBoundingClientRect().right + 1) lost.push('the size ' + words.textContent)
  }
  // What a key does has room for its words, and the page beside a guide is not under it.
  for (const text of scope.querySelectorAll('.guide dd')) if (text.clientWidth < size(100)) lost.push('the words of ' + text.textContent)
  const guide = scope.querySelector('.guide-panel')?.getBoundingClientRect()
  for (const node of guide ? scope.querySelectorAll('.content, .loading, .launch .button') : []) {
    if (node.checkVisibility({ visibilityProperty: true }) && node.getBoundingClientRect().right > guide.left + 1) lost.push(`${node.className} beside the guide`)
  }
  // A name keeps enough letters to tell people apart, and a bot is always marked as one.
  for (const name of scope.querySelectorAll('.tally .name, .members .name, .scores tbody:has(.self) tr:not(.team) th span')) {
    // Beside a score of five characters a phone has less room for a name.
    if (name.matches('.tally *') && innerWidth < size(352) && [...document.querySelectorAll('.tally b')].some(score => score.textContent.length > 4)) continue
    const enough = Math.min(size(38), 3.2 * parseFloat(getComputedStyle(name).fontSize))
    if (name.checkVisibility({ visibilityProperty: true }) && name.getBoundingClientRect().width < Math.min(enough, name.scrollWidth - 1)) lost.push('enough of ' + name.textContent)
  }
  const level = [...scope.querySelectorAll('.tally .name')].filter(name => name.checkVisibility({ visibilityProperty: true })).map(name => name.getBoundingClientRect().top)
  if (Math.max(...level) - Math.min(...level) > 2) lost.push('the names beside each other level')
  for (const row of scope.querySelectorAll('.members li')) {
    const parts = [...row.querySelectorAll('.name, .tags, .state, .button')].filter(part => part.checkVisibility() && (part.textContent || part.matches('.button'))).map(part => part.matches('.tags, .state') ? written(part) : part.getBoundingClientRect())
    const inside = row.getBoundingClientRect()
    if (parts.some(part => part.right > inside.right + 1 || part.bottom > inside.bottom + 1)) lost.push('all of the row for ' + row.textContent)
    if (parts.some((a, i) => parts.slice(i + 1).some(b => a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1))) lost.push('a clear row for ' + row.textContent)
  }
  for (const mark of scope.querySelectorAll('.tally small, .scores th small')) {
    const frame = mark.closest('th, .report').getBoundingClientRect(), box = mark.getBoundingClientRect()
    if (mark.checkVisibility({ visibilityProperty: true }) && (box.width < size(10) || box.right > frame.right + 1 || box.left < frame.left - 1)) lost.push('the bot mark')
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
  const cards = [...scope.querySelectorAll('.game:not(.large)')].map(card => [card.offsetTop, [...card.querySelectorAll('h3, .kind, .facts-of, .played-on, .star, .play')].map(line => Math.round(line.getBoundingClientRect().top))])
  if (cards.some(([top, lines]) => cards.some(([other, others]) => top === other && String(lines) !== String(others)))) lost.push('the cards level')
  // The picture of a server is as high as its card, whatever wraps beside it.
  for (const art of scope.querySelectorAll('.server img')) {
    if (art.checkVisibility() && Math.abs(art.getBoundingClientRect().height - art.closest('.server').clientHeight) > 1) lost.push('the whole height of the picture of ' + art.parentElement.textContent)
  }
  // The tabs look alike and stand in one line. Only Settings may keep its distance.
  const tabs = [...scope.querySelectorAll('.rail button:not(.crew)')].map(tab => [tab, ...[tab, tab.querySelector('.icon'), tab.querySelector('span')].map(part => part.getBoundingClientRect())])
  const across = tabs.length > 1 && tabs[0][1].top === tabs[1][1].top
  if (tabs.some(([, box, icon, text]) => Math.abs(box.height - tabs[0][1].height) > 0.5 || Math.abs(icon.top - box.top - tabs[0][2].top + tabs[0][1].top) > 0.5 ||
    Math.abs(text.top - icon.bottom - tabs[0][3].top + tabs[0][2].bottom) > 0.5) ||
    tabs.slice(1).some(([tab, box], i) => across ? Math.abs(box.top - tabs[0][1].top) > 0.5 : !tab.matches('.settings') && Math.abs(box.top - tabs[i][1].bottom - size(4)) > 0.5)) lost.push('the tabs alike')
  const rail = scope.querySelector('.rail')
  if (rail) for (const [tab, box] of tabs) {
    if (box.bottom > rail.getBoundingClientRect().bottom + 1) lost.push('the whole tab ' + tab.textContent)
  }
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
  if (ends.length && Math.max(...ends) < scope.querySelector('.scores').getBoundingClientRect().right - size(12)) lost.push('the scores at the edge')
  lost.push(...away)
  // Whoever returns from a round sees that there is a result without scrolling. A party without a game has to pick one first.
  const table = !document.querySelector('.ideas') && document.querySelector('.board > header h2')?.textContent !== 'Getting ready' && document.querySelector('.stacked tbody tr, .scores:not(.stacked) thead'), footer = document.querySelector('.launch')
  // In the narrowest window, the heading is enough. Its words are really there then, and whole.
  const brief = innerWidth <= size(320), result = brief ? table && document.querySelector('.board > header h2') : table
  if (table && footer && brief) {
    const box = result?.getBoundingClientRect()
    if (!result?.textContent.trim() || !result.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || box.height < size(12) || shown(result) < box.width * box.height * 0.98) lost.push('the heading of the scores')
  }
  if (result && footer && result.getBoundingClientRect().bottom > footer.getBoundingClientRect().top + 1) lost.push('the result without scrolling')
  const content = document.querySelector('.scroll, .loading') ?? document.documentElement
  return { art, lost, wide: Math.max(content.scrollWidth - content.clientWidth, document.documentElement.scrollWidth - innerWidth) }
}

const sizes = { desktop: [1280, 800], minimum: [720, 540], wide: [2560, 1300], full: [2560, 1440], widest: [3840, 1552], phone: [390, 844],
  // 1280 by 720 at 200% zoom
  zoomed: [640, 360],
  // Two columns with little room, only for tables, the library and controls.
  laptop: [960, 640], window: [1080, 690], beside: [1124, 800], narrow: [320, 640],
  // The smallest window of the guide at 200% zoom.
  least: [180, 200],
  // Just too wide for the smallest buttons.
  between: [432, 844],
  // And the first one with the tabs beside the page, where the page is narrower than the window.
  above: [641, 480],
  // As low, with the tabs below the page, and both ends of that layout. Only for what follows a round.
  squat: [520, 480], lowest: [520, 441], taller: [520, 640],
  // Small phones, where a finger needs larger buttons. Only for the bar of a round.
  thumb: [360, 640], pocket: [320, 640],
  // The same phone after a round began in a larger window, at the scale that it began with.
  held: [320, 640], 'held-little': [320, 640], 'held-most': [320, 640], 'held-mouse': [320, 640], 'held-edge': [400, 640] }
/** The window and the scale that each of these began with. */
const began = { held: [400, 800, 125], 'held-little': [400, 800, 110], 'held-most': [512, 800, 160], 'held-mouse': [512, 800, 160], 'held-edge': [500, 800, 125] }
/** Who won, as the page says it. In the narrowest window that is all there is room for, so a heading about something else would hide it. */
const winners = { 'visit-playing': 'River wins', 'results-teams': 'Flood wins', 'results-solo': 'You win', 'results-bot': 'Vesper (bot) wins' }
/** What somebody on an open server never sees, because its host refuses it. */
const refused = 'Create party, Play next, Add to queue, Change map, Change game or map, Change mode, Skip, Invite, Ready, Sit out, Wait for a place'.split(', ')
/** Presses that an open server takes in its own way, and the last thing the lobby hears. */
const presses = { 'visit-ready': [['Cancel visit'], { type: 'cancel-proposal', id: 'plan' }], 'server-seated': [['Watch'], { type: 'spectate', spectating: true, expected: 'q0' }], 'library-visiting': [['Stop'], { type: 'return' }], 'server-playing-players': [['Block River', 'Block River?'], { type: 'remove', playerId: 'p1' }],
  'match-players': [['Remove River', 'Remove River?'], { type: 'remove', playerId: 'p1' }] }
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
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, ...(['thumb', 'pocket'].includes(size) || began[size] && size !== 'held-mouse') && { hasTouch: true, ...engine !== 'firefox' && { isMobile: true } } })
    page.on('pageerror', error => faults.push(`${size}: ${error.message}`))
    for (const name of names) {
      if (['squat', 'lowest', 'taller'].includes(size) && !/^(party-countdown|party-countdown-out|results-rotated|results-teams)$/.test(name)) continue
      if ((['thumb', 'pocket'].includes(size) || began[size]) && !/^match(-(bots|ahead|duel|names|four|hundred|teams|lost|watched|many|two|short|below|coached|observed|titled|practice))?$|^server-playing$/.test(name) && !(size === 'thumb' && /^party-(nine|dozen)$/.test(name)) && !(size === 'pocket' && /^(party|visit|server)-/.test(name) && !/elsewhere|^party-words$|^server-(late|reserve|blind)$|^party-(organizer|watch-running)$/.test(name))) continue
      if (['full', 'widest'].includes(size) && !/^(party-(teams|queue|empty|watch-running)|results-teams|server-(own|next)|servers|visit-(asked|away))$/.test(name)) continue
      if (['laptop', 'window'].includes(size) && !/^(results|library|guide|documents|settings|account|controls|servers|visit)/.test(name) || size === 'least' && !name.startsWith('guide-page') || ['between', 'above'].includes(size) && !/^(visit|party)/.test(name) || size === 'beside' && !/^(library|documents)/.test(name) || size === 'narrow' && !winners[name] && !/^(library|documents|settings|account|controls|match-controls|servers|visit)/.test(name)) continue
      // Some states have a second view behind a button.
      const second = { 'modes-default': 'Change map', 'modes-fallback': 'Change map', 'party-teams': 'Change map', 'party-alone': 'Change map', 'party-shelf': 'Change game or map', 'match-names': 'Leave', 'match-four': 'Leave', 'match-bots': 'End match', 'match-duel': 'End match', 'match-teams': 'End match', 'match-hundred': 'End match', 'match-two': 'End match', 'match-short': 'End match', 'match-watched': 'End match', 'match-many': 'Leave', 'match-below': 'Leave', 'match-lost': 'Players', 'match-unsaved': 'Preferences', 'match-controls': 'Preferences', 'settings-downloads': 'Maps in Arena', 'match-internet': 'Preferences', match: 'Players', 'loading-preparing': 'Players', 'server-playing': 'Players', 'server-refused': 'Players' }[name]
      for (const press of second ? ['', second] : ['']) {
        const label = `${name}${press ? '-' + press.split(' ')[0].toLowerCase() : ''}-${size}${theme === 'dark' ? '-dark' : ''}`
        const [wide0, high0, scale] = began[size] ?? []
        if (scale) await page.setViewportSize({ width: wide0, height: high0 })
        await page.goto(`${base}?state=${name}&theme=${theme}${scale ? `&scale=${scale}` : ''}`)
        if (scale) {
          await page.evaluate(() => holdScale())
          await page.setViewportSize({ width, height })
          if (await page.evaluate(() => document.documentElement.style.fontSize) !== `${scale}%`) faults.push(`${label}: the round does not keep its scale`)
        }
        // The download shows once the storage has answered, and takes the most room. The desktop app has every file already.
        // The page of the guide has no party, and in a narrow window the guide covers it.
        if (await page.evaluate(() => globalThis.fetches && document.querySelector('.stage')?.checkVisibility({ visibilityProperty: true }))) {
          await page.locator('.stage .ahead button').waitFor({ timeout: 8000 }).catch(() => faults.push(`${label}: never shows the download`))
        }
        // A narrow bar has no room for the players, so they stand in Preferences.
        const folds = press === 'Players' && !await page.locator('#open-players').isVisible()
        if (folds && width > 520) faults.push(`${label}: hides the players`)
        if (press) await page.getByRole('button', { name: folds ? 'Preferences' : press, exact: true }).click()
        await page.evaluate(() => Promise.all([...document.images].map(image => {
          image.loading = 'eager' // WebKit never settles decode() for a lazy image out of view.
          return image.decode().catch(() => {})
        })))
        await page.screenshot({ path: new URL(`${label}.png`, shots).pathname.replace(/^\/(\w:)/, '$1') })
        // Every score shows all of its digits at every width, also while a question is open.
        if (size === 'desktop' && theme !== 'dark' && /^match-(ahead|bots|names|four|hundred|teams|watched|many|two|short|below|coached|observed|titled|practice)$/.test(name)) for (const width of [...Array.from({ length: 61 }, (_, n) => 320 + 16 * n), ...[22, 26.875, 32.5, 40, 47.5, 53.75, 58.75, 67.5, 75.9375, 79.9375].flatMap(edge => [Math.floor(edge * 16), Math.floor(edge * 16) + 1])]) {
          await page.setViewportSize({ width, height: 720 })
          const cut = await page.evaluate(() => [...document.querySelectorAll('.matchbar .tally b')].filter(score => {
            const range = document.createRange(), report = score.closest('.report').getBoundingClientRect()
            range.selectNodeContents(score)
            const { left, right } = range.getBoundingClientRect()
            return score.checkVisibility({ visibilityProperty: true }) && (left < report.left - 1 || right > report.right + 1)
          }).map(score => score.textContent))
          if (cut.length) faults.push(`${label}: cuts off ${cut.join(' and ')} at ${width}`)
          if (name === 'match-observed' && !press && await page.locator('.matchbar .tally b:visible').count() !== 2) faults.push(`${label}: a spectator loses a score at ${width}`)
          const out = await page.evaluate(() => [...document.querySelectorAll('.matchbar button')].filter(button => button.checkVisibility() && (button.getBoundingClientRect().right > innerWidth || button.getBoundingClientRect().left < 0)).map(button => button.textContent))
          if (out.length) faults.push(`${label}: pushes ${out.join(' and ')} out of the window at ${width}`)
        }
        await page.setViewportSize({ width, height })
        if (/^(Leave|End match)$/.test(press) && /^match-/.test(name) && !await page.locator('.matchbar .asking').count()) faults.push(`${label}: the question closed too early to look at it`)
        // The question in place of Leave is narrower than the buttons it stands for. Nothing beside it may move, at any width.
        if (size === 'desktop' && theme !== 'dark' && /^(visit-ready|visit-asked|party-countdown|party-loading-out)$/.test(name)) {
          const bar = () => page.evaluate(() => [document.querySelector('.launch'), document.querySelector('.launch .state')].map(node => { const { x, y, height } = node.getBoundingClientRect(); return [x, y, height].map(Math.round).join() }).join(' and '))
          const leave = page.getByRole('button', { name: 'Leave', exact: true })
          // A low window has Invite in this bar at more widths.
          for (const height of [720, 420]) for (let width = 430; width <= 1150; width += 24) {
            await page.setViewportSize({ width, height })
            const before = await bar()
            await leave.click()
            await page.getByRole('button', { name: 'Leave the party?' }).waitFor()
            const asked = await bar()
            if (before !== asked) faults.push(`${label}: the question moves the bar at ${width} x ${height} from ${before} to ${asked}`)
            await page.keyboard.press('Escape')
            await leave.waitFor()
          }
          // The window can change while the question is open. What was measured for it then counts no more.
          await page.setViewportSize({ width: 740, height: 720 })
          await leave.click()
          await page.setViewportSize({ width: 320, height: 640 })
          const question = page.getByRole('button', { name: 'Leave the party?' })
          // The page hears about its new size with a next frame.
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
          if (await question.evaluate(node => node.style.minWidth || node.getBoundingClientRect().right > innerWidth)) faults.push(`${label}: the question keeps the width of the old window`)
          await page.keyboard.press('Escape')
          await leave.waitFor()
          await page.setViewportSize({ width, height })
        }
        // Only the leader can bring the party back. A friend at home reads who to wait for, also without a place in the round.
        const back = { 'visit-away': 'Waiting for Morgan to bring the party back from the server.', 'visit-away-out': 'Waiting for Morgan to bring the party back from the server.', 'visit-away-empty': 'Waiting for Morgan to bring the party back from the server.', 'visit-away-leader': 'Bring the party back from the server before starting a round.' }[name]
        if (back) {
          const said = await page.locator('.launch .state [role=status]').first().innerText()
          if (!said.startsWith(back)) faults.push(`${label}: says ${said}`)
        }
        for (const bare of await page.locator('.matchbar button').evaluateAll(all => all.filter(node => !node.title && !node.matches('.asking') && ![...node.querySelectorAll('span')].some(words => words.getBoundingClientRect().width > 2)).map(node => node.textContent))) faults.push(`${label}: no hint at ${bare}`)
        // The weapons, and what only one game has, stand at the end of its page.
        if (/^controls-(game|defaults)$/.test(name)) {
          await page.locator('.table').evaluate(group => group.scrollIntoView({ block: 'end' }))
          await page.screenshot({ path: new URL(`${name}-end-${size}${theme === 'dark' ? '-dark' : ''}.png`, shots).pathname.replace(/^\/(\w:)/, '$1') })
        }
        // The questions of an account can be longer than a window.
        if (await page.locator('.part > .account').count()) {
          await page.locator('.part > .account').evaluate(section => section.scrollIntoView({ block: 'end' }))
          await page.screenshot({ path: new URL(`${label}-end.png`, shots).pathname.replace(/^\/(\w:)/, '$1') })
        }
        const { art, wide, lost } = await page.evaluate(measure)
        if (art >= 0.5) faults.push(`${label}: artwork covers ${Math.round(art * 100)}% of the window`)
        if (wide > 0) faults.push(`${label}: scrolls sideways by ${wide}px`)
        for (const name of lost) faults.push(`${label}: cannot reach ${name}`)
        if (size === 'narrow' && winners[name]) {
          const said = await page.locator('.board > header h2').allTextContents()
          if (String(said) !== winners[name]) faults.push(`${label}: says ${said} instead of ${winners[name]}`)
        }
        // On the screens of most desktops the host has everything in view.
        if (name === 'party-teams' && !press && ['full', 'widest'].includes(size)) {
          const below = await page.evaluate(() => [...document.querySelectorAll('.columns section:not(section section)')].filter(part => part.getBoundingClientRect().bottom > document.querySelector('.launch').getBoundingClientRect().top).map(part => part.className))
          if (below.length) faults.push(`${label}: has to scroll for ${below}`)
        }
        if (name === 'internet-ending' && !await page.locator('.launch .ending').count()) faults.push(`${label}: never says that sharing ends`)
        if (name === 'library-saving-failed' && !await page.getByRole('button', { name: /^Try again/ }).count()) faults.push(`${label}: offers no second try`)
        if (/^(library.*-open$|documents)/.test(name) && !await page.locator('.documents').count()) faults.push(`${label}: nothing is open`)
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
        if (name === 'servers-party' && !await page.getByText('1 free, party of 4', { exact: true }).count()) faults.push(`${label}: cannot compare free places with party size`)
        // Nothing starts while the party still answers. The leader can end that from the bar, and the others hear whom they wait for.
        if (/^visit-(asked|asked-out|asked-watching|password|full|ready|crowded|failed|failed-leader|pass|sign-in)$/.test(name)) {
          const leads = /^visit-(password|full|ready|crowded|failed-leader)$/.test(name), cancel = page.locator('.launch').getByRole('button', { name: 'Cancel visit', exact: true })
          const launch = page.locator('#launch')
          if (await cancel.count() !== Number(leads) || leads && (!await cancel.isEnabled() || await launch.isEnabled())) faults.push(`${label}: does not keep the round waiting for the visit`)
          const out = await page.locator('.launch .row').getByRole('button').evaluateAll(all => all.filter(node => { const { left, right } = node.getBoundingClientRect(), page = node.closest('.content').getBoundingClientRect(); return left < page.left - 1 || right > page.right + 1 }).map(node => node.textContent))
          if (out.length) faults.push(`${label}: cannot reach ${out} beside Launch`)
          if (!/failed$/.test(name) && !await page.getByText(leads ? 'Cancel the visit before starting a round.' : /^Waiting for .+ to decide about the server\./).count()) faults.push(`${label}: does not say why no round starts`)
        }
        // Whoever only watches hears what they can really do to play.
        const advice = { 'server-watcher': 'Leave and rejoin as a player.', 'server-watcher-full': 'Rejoin as a player once a place is free.', 'server-blind': 'Leave and rejoin as a player.', 'visit-watcher': 'Choose Play on the next visit of your party.', 'visit-watcher-alone': 'Go back and rejoin as a player.' }[name]
        if (advice) {
          const status = page.locator('#launch-status')
          if (!(await status.innerText()).endsWith(advice)) faults.push(`${label}: visitor cannot tell how to play`)
          if (size === 'phone' && name !== 'server-blind' && await page.locator('.launch > .row').evaluate(row => row.getBoundingClientRect().width > row.firstElementChild.getBoundingClientRect().width + 1)) faults.push(`${label}: one button takes room from the words beside it`)
        }
        if (/^server-|-visiting$/.test(name)) {
          if (name === 'server-watcher-lost' && !await page.getByText('Reconnecting to the server.').count()) faults.push(`${label}: reserves a place for a spectator`)
          if (name === 'server-reserve') {
            if (await page.locator('.launch .primary').count() !== 1 || !await page.locator('.launch #place.primary').count()) faults.push(`${label}: joining the next round should stand out`)
            await page.getByRole('button', { name: 'Join next round' }).click()
            const [, command] = await page.evaluate(() => window.calls.at(-1))
            if (command.type !== 'seat' || !command.seated || !command.wait || !command.expected) faults.push(`${label}: does not ask for a place`)
          }
          for (const button of refused) if (await page.getByRole('button', { name: button, exact: true }).count()) faults.push(`${label}: offers ${button}`)
          const said = { 'server-blind': 'Nobody can watch this game.', 'server-refused-players': 'could not block', 'settings-visiting': 'the name you came with' }[name + (press && '-' + press.toLowerCase())]
          if (said && !await page.getByText(said).count()) faults.push(`${label}: never says ${said}`)
          if (name === 'server-watcher' && await page.getByRole('button', { name: /^(Join|Take a place|Wait for a place|Sit out)\b/ }).count()) faults.push(`${label}: offers a place`)
          if (await page.locator('.sides option[value=""]').count()) faults.push(`${label}: takes a place away`)
          if (/your party|in party/i.test(await page.locator('body').innerText())) faults.push(`${label}: calls strangers a party`)
        }
        const [steps, heard] = presses[name + (press && '-' + press.toLowerCase())] ?? []
        // What covers the page has the same button, and the one below it is out of reach.
        for (const button of steps ?? []) await page.getByRole('button', { name: button, exact: true }).and(page.locator(':not([inert] *)')).click()
        const last = steps && await page.evaluate(() => window.calls.at(-1))
        if (steps && JSON.stringify(last) !== JSON.stringify(['send', heard])) faults.push(`${label}: sends ${JSON.stringify(last)}`)
        const expected = { 'match-bots': 2, 'match-ahead': 2, 'match-duel': 2, 'match-names': 2, match: 2, 'match-teams': 2, 'match-lost': 2, 'match-four': 4, 'match-hundred': 4, 'match-watched': 4, 'match-many': 4, 'match-two': 2, 'match-short': 2, 'match-below': 2, 'match-coached': 1, 'match-observed': 2, 'match-practice': 1, 'match-titled': 2 }[name]
        if (expected && (['phone', 'thumb', 'pocket'].includes(size) || began[size]) && (!press || press === 'Players')) {
          const bar = await page.locator('.matchbar .tally b').evaluateAll(all => all.filter(one => one.checkVisibility({ visibilityProperty: true })).length)
          if (bar !== expected) faults.push(`${label}: shows ${bar} of ${expected} scores`)
        }
        // Two names fit a narrow bar: this player and the best of the others.
        if (/^match-(bots|ahead)$/.test(name) && (['phone', 'thumb', 'pocket'].includes(size) || began[size]) && !press) {
          // The bar cuts off what leaves the room between its buttons.
          const seen = await page.locator('.report').evaluate(report => { const room = report.getBoundingClientRect(); return [...report.querySelectorAll('.tally')].filter(one => { const { left, right, width } = one.getBoundingClientRect(); return width && left >= room.left - 1 && right <= room.right + 1 }).map(one => one.innerText) })
          if (seen.length !== 2 || !(name === 'match-bots' ? /31$/ : /14$/).test(seen[0]) || !(name === 'match-bots' ? /14$/ : /9$/).test(seen[1])) faults.push(`${label}: shows the scores ${seen.join(' and ')}`)
        }
        // The keyboard stays with the panel when another width takes away what it was on, and finds a button that is there.
        if (name === 'loading-preparing' && press && size === 'desktop') {
          const on = async (what, test) => { if (!await page.waitForFunction(test, null, { timeout: 3000 }).then(() => true, () => false)) faults.push(`${label}: loses the keyboard ${what}`) }
          await page.setViewportSize({ width: 390, height })
          await page.locator('.sheet').getByRole('button', { name: 'Close', exact: true }).click()
          await on('on the way back', () => document.activeElement?.id === 'open-preferences')
          await page.keyboard.press('Enter')
          await page.getByRole('button', { name: 'Remove River', exact: true }).focus()
          await page.setViewportSize({ width, height })
          await on('in a wider window', () => document.activeElement?.matches('.sheet'))
        }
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
