// Drives the real interface, server and sandbox with two sample games.
// node --import tsx tests/app/lobby.ts [--only=party,keys] [--late-inventory]
// --late-inventory holds the first guest list until play. Requires modeInventory in the selection.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import type { Browser, BrowserContext, BrowserContextOptions, Locator, Page, Route, WebSocketRoute } from 'playwright-core'
import { WebSocket } from 'ws'
import { partyLimit } from '../../shared/protocol.ts'
import { listenAccounts } from '../../relay/accounts/http'
import { stage } from '../../scripts/stage'
import { portable } from '../../shared/sync'
import { definition, makeFixture } from '../packages/fixture'
import { checkWebKitPointer } from '../play/pointer.ts'
import { teamBar, watchInventory } from './mode-inventory'
import { engine, launch } from './browser.mjs'
import { invented } from './shelf.ts'
import { createParty, enterName, openGame, pasteInvitation, toPage } from './steps.ts'

await mkdir('.audit', { recursive: true })
const out = await mkdtemp('.audit/app-check-')
let browser: Browser
// Node looks for the words of a failed `assert.ok` in this file. The loader gives it a few very long lines instead, and Node searches those for minutes while nothing else runs, not even a timeout.
assert.ok = function ok(value: unknown, message?: string | Error): asserts value {
  if (value) return
  throw message instanceof Error ? message : new assert.AssertionError({ message: message ?? 'This is not so', actual: value, expected: true, operator: '==', stackStartFn: ok })
}
/** Whether the scenario, or what comes before and after them all, went wrong. */
let failed = false
/** Why nothing new may start. */
let halt = ''
let signalled: NodeJS.Signals | undefined
/** Every server that has not ended. */
const servers = new Set<ChildProcess>()
/** Every window that is not closed, also one that is still on its way. */
const contexts = new Set<Promise<BrowserContext>>()

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  signalled ??= signal
  halt ||= signal
  // The scenario cannot go on without it. The clean-up below waits for the same close and tells if it failed.
  void closeBrowser()?.catch(() => {})
})
/** Something failed that nobody waited for. */
function stray(error: unknown) {
  failed = true
  halt ||= 'An error came that nobody waited for.'
  console.error('ERROR', error)
}
process.on('uncaughtException', stray)
process.on('unhandledRejection', stray)
/** The clean-up below has begun to remove the files. */
let removing = false
// Only for an end that skips that clean-up. After it, nothing is left to do here.
process.on('exit', () => {
  for (const service of servers) service.kill('SIGKILL')
  if (removing) return
  try {
    rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (error) {
    console.error('ERROR', error)
  }
})

/** Whatever starts something asks this first. */
function proceed() {
  if (halt) throw new Error('Stopped: ' + halt)
  if (!browser.isConnected()) throw new Error('The browser is gone.')
}
async function within<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(what + ' took too long.')), 20_000) })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}
/** One part of a clean-up. If it fails, the other parts still get their turn, but nothing new starts. */
async function attempt(what: string, work: () => Promise<unknown>) {
  try {
    await within(work(), what)
  } catch (error) {
    failed = true
    halt ||= 'A clean-up failed.'
    console.error('ERROR', what, error)
  }
}

const endings = new WeakMap<object, Promise<void>>()
/** Ends a window or a server once. Whoever asks again waits for the same end, also after it took too long. */
function end(handle: object, work: () => Promise<void>) {
  const ending = endings.get(handle) ?? work()
  endings.set(handle, ending)
  return ending
}
// A signal during launch may still see the previous browser.
const closeBrowser = (current = browser) => current && end(current, () => current.close())

/** Every window belongs to the scenario that opened it. */
function newContext(options?: BrowserContextOptions) {
  proceed()
  const made = browser.newContext(options)
  contexts.add(made)
  return made
}

const stop = (service: ChildProcess) => end(service, async () => {
  // Without a number it never started.
  if (!servers.has(service) || !service.pid) return
  const ended = once(service, 'exit')
  service.kill()
  await ended
})

/** Closes what a scenario opened. This also reaches a window that arrives meanwhile. */
async function release() {
  for (const made of contexts) await attempt('Closing a window', () => end(made, async () => {
    // Whoever asked for a window that never came has heard why.
    const context = await made.catch(() => null)
    await context?.close()
    contexts.delete(made)
  }))
  if (browser?.isConnected()) await attempt('Looking for other windows', async () => assert.equal(browser.contexts().length, 0, 'open them with newContext'))
  for (const service of servers) await attempt('Stopping a server', () => stop(service))
}

/** Arena with two of the settings an account may hold, and some that it may not. */
const synced = Object.assign(definition('arena'), { name: 'Arena', playerSettings: [{ id: 'color', label: 'Armour colour', kind: 'choice', default: 'amber', options: [{ value: 'amber', label: 'Amber' }, { value: 'sky', label: 'Sky' }, { value: 'mint', label: 'Mint' }] }] })
synced.localSettings.push({ id: 'motion', label: 'Tool sway and bob', kind: 'toggle', default: true })

async function prepare() {
  const games = await Promise.all(['signal', 'orbit'].map(id => makeFixture(join(out, 'games', id), id)))
  const orbit = join(out, 'games/orbit/game.json'), manifest = JSON.parse(await readFile(orbit, 'utf8'))
  manifest.settings.push({ id: 'crew', label: 'Fill teams', kind: 'toggle', default: false },
    { id: 'bots', label: 'Fill with bots up to', kind: 'number', default: 3, min: 0, max: 8, step: 1 })
  manifest.maps[0].fill = 'bots'
  // An action that no other game has.
  manifest.localSettings.push({ id: 'boost', label: 'Boost', kind: 'key', default: 'KeyB' })
  Object.assign(manifest.maps[1], { minPlayers: 2, teamBalance: { target: 'equal', fill: 'crew' }, teamScoreLabel: 'Points' })
  await writeFile(orbit, JSON.stringify(manifest))
  await stage(join(out, 'dist'), games)
  // A friend with fewer games.
  await stage(join(out, 'other'), games.slice(0, 1))
  // Three maps in the order a game may list them. Only the last one suits three players.
  const trio = definition('trio'), relay = trio.maps[0]!
  Object.assign(trio, { name: 'Trio', maps: [['pair', 'Pair', 2], ['square', 'Square', 4], ['circle', 'Circle', 3]].map(([id, name, size]) => ({ ...relay, id, name, minPlayers: size, maxPlayers: size })) })
  // A map with fewer seats than the game can fill. On the last one the seats are not a number its setting can take.
  const crew = definition('crew')
  Object.assign(crew, { name: 'Crew', maps: [['wide', 'Wide', 8, 'bots'], ['cabin', 'Cabin', 6, 'bots'], ['raft', 'Raft', 6, 'pairs']].map(([id, name, size, fill]) => ({ ...relay, id, name, maxPlayers: size, fill })) })
  crew.settings.push({ id: 'bots', label: 'Fill with bots up to', kind: 'number', default: 3, min: 0, max: 8, step: 1 },
    { id: 'pairs', label: 'Fill by four up to', kind: 'number', default: 0, min: 0, max: 8, step: 4 })
  await stage(join(out, 'caps'), [await makeFixture(join(out, 'games/crew'), crew)])
  // A game that friends can watch, and one that they cannot.
  const show = Object.assign(definition('show'), { name: 'Show', spectators: true as const, guide: [{ title: 'The idea', text: 'Tap first.' }] })
  await stage(join(out, 'shown'), [await makeFixture(join(out, 'games/show'), show), games[0]!])
  // A game and one of its maps with a guide, another map and another game without.
  const guided = definition('signal'), [, second] = guided.maps
  guided.guide = [{ title: 'The idea', text: 'Tap first.' }, { title: 'Moves', entries: [
    { name: 'Tap', image: 'cover.png', text: 'The only move.', uses: [{ key: 'tap', text: 'One point.' }] }, { name: 'Lean', text: 'For looks.', uses: [{ key: 'lean', text: 'Leans over.' }] }] }]
  second!.guide = [{ title: 'Pairs', text: 'Two points for each tap.' }]
  // The same map has another mode, to which that does not apply.
  Object.assign(second!, { modeName: 'Two by two', modes: [{ id: 'calm', name: 'Calm', description: 'Nobody is in a hurry.', format: 'Individual', teams: [], settings: [...relay.settings,
    { id: 'pace', label: 'Pace', kind: 'choice', default: 'slow', options: [{ value: 'slow', label: 'Slow', description: 'One tap a second.' }, { value: 'free', label: 'Free' }] }] }] })
  const echo = Object.assign(definition('echo'), { name: 'Echo', guide: [{ title: 'Listen', text: 'Tap when it sounds.' },
    { title: 'Sounds', entries: Array.from({ length: 32 }, (_, i) => ({ name: `Sound ${i + 1}`, text: 'Comes from behind you, a little later than the one before it.' })) }] })
  // A map with more to read than fits, in two parts.
  echo.maps[1]!.guide = ['Caves', 'Cliffs'].map(title => ({ title, entries: Array.from({ length: 12 }, (_, i) => ({ name: `${title} ${i + 1}`, text: 'Every sound comes back here, and the second one counts too.' })) }))
  // Its modes share a choice. The calm one leaves out the first of two options with the same name.
  const depths = Array.from({ length: 14 }, (_, i) => ({ value: `d${i}`, label: i < 2 ? 'Shallow' : `Depth ${i}`, description: `You hear it ${i} seconds later.` }))
  const depth = (options: typeof depths) => ({ id: 'depth', label: 'Depth', kind: 'choice' as const, default: 'd3', options })
  echo.maps[1]!.settings.push(depth(depths))
  Object.assign(echo.maps[1]!, { modeName: 'Loud', modes: [{ id: 'quiet', name: 'Quiet', description: 'Nobody shouts.', format: 'Individual', teams: [], settings: [...relay.settings, depth(depths.slice(1))] }] })
  await stage(join(out, 'guides'), [await makeFixture(join(out, 'games/guided'), guided), games[1]!, await makeFixture(join(out, 'games/echo'), echo)])
  // More actions than a panel opens with.
  const many = definition('signal')
  for (let n = 1; n < 10; n++) many.localSettings.push({ id: `extra${n}`, label: `Extra ${n}`, kind: 'key', default: `Digit${n}` })
  await stage(join(out, 'many'), [await makeFixture(join(out, 'games/many'), many)])
  // Two games that share a mode, each with sides of its own, and a map that does not have it.
  const [dash, loop] = ['dash', 'loop'].map((id, index) => {
    const teams = (index ? ['Red', 'Blue'] : ['Sun', 'Moon']).map((name, n) => ({ id: name.toLowerCase(), name, color: n ? '#215898' : '#b41c14' }))
    const made = definition(id), goal = { ...relay.settings[0]!, default: 2 } as typeof relay.settings[number]
    made.settings.push({ id: 'pace', label: 'Pace', kind: 'number', default: 1, min: 1, max: 9, step: 1 })
    const pairs = { id: 'pairs', name: 'Team taps', description: 'Tap for your side.', format: 'Two teams', teams, settings: [goal] }
    return Object.assign(made, { name: index ? 'Loop' : 'Dash', maps: [{ ...relay, modeName: 'Tap race', modes: [pairs] }, ...index ? [] : made.maps.slice(1)] })
  })
  await stage(join(out, 'modes'), [await makeFixture(join(out, 'games/dash'), dash), await makeFixture(join(out, 'games/loop'), loop)])
  // Numbers far from zero, and numbers written with an exponent.
  trio.settings.push({ id: 'depth', label: 'Depth', kind: 'number', default: 1000000, min: 1000000, max: 1000000.01, step: 0.001 },
    { id: 'grain', label: 'Grain', kind: 'number', default: 1e-7, min: 1e-7, max: 1e-6, step: 1e-7 })
  await stage(join(out, 'sizes'), [games[0]!, await makeFixture(join(out, 'games/trio'), trio)])
  // Arena's longest names. Its sizes are made up, so a party of three is too large for one map and too small for another.
  const arena = definition('arena')
  const [all, sides] = [['deathmatch', 'Deathmatch'], ['team-deathmatch', 'Team deathmatch']].map(([id, name], index) => ({
    id: id!, name: name!, description: 'The same rules on every map.', format: index ? 'Two teams' : 'No teams',
    teams: index ? [{ id: 'ember', name: 'Ember', color: '#b41c14' }, { id: 'tide', name: 'Tide', color: '#215898' }] : [], settings: relay.settings }))
  Object.assign(arena, { name: 'Arena', maps: [
    { ...relay, id: 'sluice', name: 'Sluice', modeName: 'Floods', modes: [all, sides] },
    { ...relay, id: 'heliostat', name: 'Heliostat', modeName: 'The light', modes: [all, sides], minPlayers: 4 },
    { ...relay, id: 'counterweight', name: 'Counterweight', modeName: 'Last team standing', modes: [sides], format: 'Two teams', teams: sides!.teams, maxPlayers: 2 }] })
  await stage(join(out, 'named'), [games[0]!, await makeFixture(join(out, 'games/arena'), arena)])
  await stage(join(out, 'synced'), [games[0]!, await makeFixture(join(out, 'games/synced'), synced)])
}

/** Every scenario has a server of its own. A server runs one game less than it has processors, so scenarios that share one
 *  can take each other's place. It sees the same few processors here on every computer. */
async function serve(processors = 4, edition = 'dist') {
  proceed()
  const few = `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; os.availableParallelism = () => ${processors}; syncBuiltinESMExports()`
  const service = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(few), join(out, edition, 'server.mjs')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  })
  servers.add(service)
  const ended = once(service, 'exit').then(() => { servers.delete(service) })
  const [line] = await within(Promise.race([once(service.stdout, 'data'), ended.then(() => { throw new Error('The server exited') })]), 'Starting a server')
  proceed()
  const base = String(line).trim().split(/\s+/).at(-1)!
  const open = (name = '', url = base) => visit(name, url)
  async function create(name: string, gameName = 'Signal') {
    const page = await open(name)
    await createParty(page, gameName)
    await heading(page, 'Your party').waitFor()
    return page
  }
  return { base, open, create, close: () => attempt('Stopping a server', () => stop(service)) }
}
type Host = Awaited<ReturnType<typeof serve>>

const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name, exact: true })
/** In a tab of the lobby, or beside a round. */
const guideOf = (page: Page) => page.locator('.guide-panel, .documents:has(.guide)')
const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name, exact: true })
async function atScale(page: Page, percent: number) {
  try {
    await page.waitForFunction(size => Math.abs(parseFloat(getComputedStyle(document.documentElement).fontSize) - size) < 0.01, 16 * percent / 100)
  } catch (error) {
    const seen = await page.evaluate(() => ({
      screen: [screen.width, screen.height], viewport: [innerWidth, innerHeight], density: devicePixelRatio,
      visibility: document.visibilityState, font: getComputedStyle(document.documentElement).fontSize,
      matches: matchMedia(`(device-width: ${screen.width}px)`).matches
    })).catch(() => undefined)
    console.error('Expected scale', percent, 'but saw', seen)
    throw error
  }
}
/** Opens a part of Settings, and there the page of one game or kind of game. */
async function toPart(page: Page, part: string, place?: string) {
  await toPage(page, 'settings')
  await openPart(page, part)
  if (place) await page.locator('.sections').getByRole('button', { name: new RegExp('^' + place) }).click()
}
/** The same for someone who is in Settings already. A narrow window has a list to choose from. */
async function openPart(page: Page, part: string) {
  await page.locator('.preferences').waitFor()
  const list = page.getByRole('combobox', { name: 'Section' })
  if (await list.isVisible()) await list.selectOption(part)
  else await button(page, part).click()
}
const toDownloads = (page: Page) => toPart(page, 'Downloads')
const game = (page: Page) => page.frameLocator('iframe')

/** Whether someone who looks at the window sees it up to all four sides, wherever the page is scrolled. */
const inView = (part: Locator) => part.evaluate(node => {
  const { left, top, right, bottom, width, height } = node.getBoundingClientRect(), x = left + width / 2, y = top + height / 2
  return width > 0 && height > 0 && [[x, top + 1], [x, bottom - 1], [left + 1, y], [right - 1, y]]
    .every(([x, y]) => node.contains(document.elementFromPoint(x!, y!)))
})
/** Whether its words stay within it. */
const fits = (part: Locator) => part.evaluate(node => {
  const range = document.createRange()
  range.selectNodeContents(node)
  const text = range.getBoundingClientRect(), box = node.getBoundingClientRect()
  return text.width > 0 && text.left >= box.left - 1 && text.right <= box.right + 1 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1
})

/** The confirmation should still be under the finger that tapped Leave, even when the status takes several lines. */
async function askToLeave(page: Page) {
  const leave = button(page, 'Leave')
  await leave.scrollIntoViewIfNeeded()
  const point = await leave.evaluate(node => {
    const box = node.getBoundingClientRect()
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  })
  await page.mouse.click(point.x, point.y)
  const question = button(page, 'Leave the party?')
  await question.waitFor()
  assert.ok(await question.evaluate((node, { x, y }) =>
    node.contains(document.elementFromPoint(x, y)), point), `Leave stays under the pointer at ${page.viewportSize()!.width}`)
}

async function visit(name: string, url: string) {
  const context = await newContext({ viewport: { width: 1280, height: 800 } })
  if (engine === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => { failed = true; console.error('FAIL ', name, error.message) })
  await page.goto(url)
  await page.locator('h1').waitFor()
  if (name) await enterName(page, name)
  return page
}
/** What an input method does to a field, up to a step or up to its end. */
const compose = (field: Locator, value: string, cursor: number, done: boolean) => field.evaluate((field: HTMLInputElement, [value, cursor, done]) => {
  field.value = value
  field.setSelectionRange(cursor, cursor)
  field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
  if (done) field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
}, [value, cursor, done] as const)
async function invite(host: Page, name: string) {
  const link = await host.getByLabel('Invite link').inputValue()
  const page = await visit(name, link)
  await button(page, 'Join party').click()
  await heading(page, /'s party$/).waitFor()
  await host.locator('.members .name', { hasText: name }).waitFor()
  return page
}
/** Opens the list of maps with the keyboard. The last one has to be out of the page. */
async function openMaps(host: Page, at: string) {
  assert.equal(await host.locator('.picker').count(), 0, `the last list of maps is gone before Enter, ${at}`)
  await button(host, 'Change game or map').press('Enter')
  await host.getByRole('dialog').waitFor().catch(cause => { throw new Error(`Enter opens no list of maps, ${at}`, { cause }) })
}
/** Waits until the list of maps is out of the page. A closed dialog has no role any more, but Chrome tells the app only with its next frame, and until then its button opens nothing. */
const mapsGone = (host: Page, after: string) =>
  host.locator('.picker').waitFor({ state: 'detached' }).catch(cause => { throw new Error(`The list of maps stays after ${after}`, { cause }) })
async function chooseMap(host: Page, name: string, index = 0) {
  await button(host, /^Change (game or )?map$/).click()
  await host.getByRole('dialog').locator('.choice', { hasText: name }).nth(index).click()
  await button(host, 'Use this map').click()
  await mapsGone(host, `choosing ${name}`)
}
/** Waits for the game to start. Without it, what the page says instead is the reason. */
async function playing(page: Page) {
  try {
    await game(page).locator('body[data-started="true"]').waitFor({ timeout: 15_000 })
  } catch (cause) {
    const shown = await page.locator('h1, .notice, [role=alert], .loading > .step, .loading li').allInnerTexts()
    throw new Error('The game did not start. The page says: ' + shown.join(' | ').replaceAll('\n', ' '), { cause })
  }
}

// Safari on a Mac passes over buttons unless Option is held.
const tabKey = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'

/** Plays the part of someone who only has a keyboard. */
function keyboard(page: Page) {
  const press = async (...keys: string[]) => { for (const key of keys) await page.keyboard.press(key) }
  /** The name of whatever has the focus. Empty when nothing has. */
  const place = () => page.evaluate(() => {
    const at = document.activeElement
    if (!at || at === document.body) return ''
    return (at.getAttribute('aria-label') || at.getAttribute('placeholder') || at.textContent || at.id).trim()
  })
  async function reach(name: string, key = tabKey) {
    const passed: string[] = []
    for (let i = 0; i < 60; i++) {
      const at = await place()
      if (at === name) return
      passed.push(at)
      await press(key)
    }
    assert.fail(`${key} never reached ${name}, only ${[...new Set(passed)].join(', ')}`)
  }
  /** The menu comes before the page and the bar before the game. Firefox does not come round again after the last control. */
  const back = (name: string) => reach(name, tabKey.replace('Tab', 'Shift+Tab'))
  return { page, press, place, reach, back }
}

/** Puts many games beside the ones that play. */
const withInvented = (context: BrowserContext, games = invented) => context.route('**/catalog.json', async route => {
  const catalog = await (await route.fetch()).json()
  await route.fulfill({ json: { ...catalog, games: [...catalog.games, ...games] } })
})

/** Makes the browser refuse to keep anything, or takes that back. */
const refusing = (page: Page) => (method: 'setItem' | 'removeItem', on: boolean) => page.evaluate(([method, on]) => {
  const real = Object.getOwnPropertyDescriptor(Storage.prototype, 'real ' + method)?.value ?? Storage.prototype[method]
  Object.defineProperty(Storage.prototype, 'real ' + method, { configurable: true, value: real })
  Object.defineProperty(Storage.prototype, method, { configurable: true, value: on ? () => { throw new Error('Quota') } : real })
}, [method, on] as const)

/** Presses the wheel on a key that has to be held, and looks whether all of the answer can be read. Escape leaves the key as it was. */
async function refusedWhole(page: Page, key: Locator) {
  await key.click()
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  await page.mouse.wheel(0, 60)
  const reason = page.getByRole('alert').filter({ hasText: 'Choose a key or button you can hold' })
  await reason.waitFor()
  const hidden = await reason.evaluate(node => {
    const { left, right, top, bottom } = node.getBoundingClientRect()
    return [[left + 4, top + 4], [right - 4, top + 4], [left + 4, bottom - 4], [right - 4, bottom - 4]].filter(([x, y]) => document.elementFromPoint(x!, y!) !== node)
  })
  assert.deepEqual(hidden, [], 'every corner of the reason is in view')
  await page.keyboard.press('Escape')
}

/** A friend with other games is out of reach for the app, and one press away in a browser. */
async function joinOtherBuild(base: string, friend: Host) {
  const host = await friend.create('Morgan')
  const theirs = host.url(), at = new URL(theirs).host
  const context = await newContext()
  // Stands in for the app's main process. It compares the real builds and never opens a real browser.
  await context.exposeFunction('revisionAt', (origin: string) =>
    fetch(origin + '/catalog.json').then(async answer => (await answer.json() as { revision: string }).revision, () => ''))
  await context.addInitScript('globalThis.__name = value => value')
  await context.addInitScript(() => {
    const main = Object.assign(window as unknown as { revisionAt(origin: string): Promise<string> },
      { opened: [] as string[], fails: false, same: false, hold: null as Promise<void> | null })
    let offer = '', attempt = 0
    Object.assign(window, { gamelobby: {
      platform: 'win32', version: 'test', sharing: async () => ({ on: false, addresses: [], port: null, error: null }),
      onSharing: () => () => {}, setTheme() {}, setBar() {}, setPlaying() {}, copy: async () => {},
      leaveHost: async () => { attempt++; offer = '' },
      async resolveInvite(text: string) {
        const mine = ++attempt
        offer = ''
        const [own, other] = await Promise.all([main.revisionAt(location.origin), main.revisionAt(new URL(text).origin)])
        await main.hold
        if (main.same) return { ok: true, socketUrl: location.origin.replace('http', 'ws') + '/ws', code: 'ABCDEFGH' }
        if (!other || own === other) return { ok: false, reason: 'unreachable' }
        if (mine === attempt) offer = text
        return { ok: false, reason: 'version' }
      },
      async openInvite() {
        const link = offer
        await main.hold
        if (!link || main.fails) return false
        main.opened.push(link)
        return true
      }
    } })
  })
  const app = await context.newPage()
  app.setDefaultTimeout(8000)
  app.on('pageerror', error => { failed = true; console.error('FAIL  builds', error.message) })
  await app.goto(base)
  const field = app.getByLabel('Join a friend'), offer = button(app, 'Open in browser'), notice = app.getByRole('alert')
  const opened = () => app.evaluate('opened')
  const join = async (link: string) => { await pasteInvitation(app, link); await button(app, 'Join').click() }
  await enterName(app, 'Noor')
  await join(theirs)
  await notice.filter({ hasText: `Your friend has a different GameLobby build or game library. You can join this party in your browser, at ${at}.` }).waitFor()
  assert.deepEqual(await opened(), [], 'nothing opens by itself')
  await offer.focus()
  await app.keyboard.press('Enter')
  await app.waitForFunction('opened.length')
  assert.deepEqual(await opened(), [theirs])
  assert.equal(await offer.count(), 1, 'the browser may have been closed, so it can be opened again')

  // Another link, even half typed, ends the offer for this one.
  await field.press('x')
  await notice.waitFor({ state: 'detached' })
  await join('http://localhost:1/#join=ABCDEFGH')
  await notice.filter({ hasText: 'No answer from localhost:1.' }).waitFor()
  assert.equal(await offer.count(), 0)
  // Also when the answer is still on its way, whatever it is. The app does not join a link that is no longer there.
  const hold = () => app.evaluate('hold = new Promise(done => { go = done }); 0')
  const release = async () => { await app.evaluate('hold = null; go()'); await app.waitForTimeout(300) }
  for (const [link, same] of [[theirs, false], ['http://localhost:1/#join=ABCDEFGH', false], [theirs, true]] as const) {
    await app.evaluate(`same = ${same}`)
    await hold()
    await join(link)
    await app.locator('form button:disabled').waitFor()
    await field.press('x')
    await app.locator('form button:enabled').waitFor()
    await release()
    assert.deepEqual([await notice.count(), await app.locator('h1').innerText()], [0, 'Party'])
    // Whoever goes to another page hears nothing about it there, nor back on this one.
    await hold()
    await join(link)
    await app.locator('form button:disabled').waitFor()
    await button(app, 'Settings').click()
    await release()
    assert.deepEqual([await notice.count(), await app.locator('h1').innerText()], [0, 'Settings'])
    await button(app, 'Party').click()
    assert.deepEqual([await notice.count(), await app.locator('h1').innerText()], [0, 'Party'])
  }
  await app.evaluate('same = false')
  // Turning the offer down ends it, and so does another page.
  for (const refuse of [() => button(app, 'Dismiss').click(), () => button(app, 'Settings').click()]) {
    await join(theirs)
    await offer.waitFor()
    await refuse()
    await offer.waitFor({ state: 'detached' })
    assert.equal(await app.evaluate('gamelobby.openInvite()'), false)
  }
  await button(app, 'Party').click()

  // No browser comes. The link is selected, ready to copy.
  await app.evaluate('fails = true')
  await join(theirs)
  await offer.waitFor()
  await hold()
  await offer.click()
  await button(app, 'Dismiss').click()
  await release()
  assert.equal(await notice.count(), 0, 'a late failure does not bring the notice back')
  await join(theirs)
  await offer.click()
  await notice.filter({ hasText: 'No browser opened. Copy the link and open it in one yourself.' }).waitFor()
  assert.equal(await offer.count(), 0)
  assert.equal(await app.evaluate("(({ id, value, selectionStart, selectionEnd }) => id === 'invitation' && value.slice(selectionStart, selectionEnd))(document.activeElement)"), theirs)
  await field.press('x')
  await notice.waitFor({ state: 'detached' })

  // An ordinary browser plays with the host's own files.
  const guest = await visit('Noor', (await opened() as string[])[0]!)
  await button(guest, 'Join party').click()
  await heading(guest, "Morgan's party").waitFor()
  await host.locator('.members .name', { hasText: 'Noor' }).waitFor()
  await button(host, 'Launch').click()
  await Promise.all([playing(host), playing(guest)])
}

const scenarios: Record<string, (host: Host) => Promise<void>> = {
  /** Two devices of one player, and a second window with somebody else's account. The real account service stands behind the address of the page, and its mail never leaves this process. */
  async account({ open }) {
    const without = await open()
    await toPart(without, 'General')
    assert.equal(await without.getByText('Email address').count() + await button(without, 'Account').count(), 0, 'a page without the service says nothing about it')
    await without.close()

    const address = 'player@example.test', other = 'other@example.test', codes: string[] = [], said: string[] = []
    let elapsed = 0
    const { base, close } = await serve(4, 'synced'), { origin } = new URL(base)
    const service = await listenAccounts({ clock: () => elapsed, deliver: async ({ code }) => { codes.push(code) }, sync: portable([definition('signal'), synced].map(game => ({ ...game, coreBytes: 0, maps: [] }))) })
    async function device(name: string, beside?: Page, codesBy = 'mail') {
      const context = beside?.context() ?? await newContext({ viewport: { width: 1280, height: 800 } }), sent: string[] = [], net = { down: false, wait: Promise.resolve() }
      const page = await context.newPage(), account = page.getByRole('region', { name: 'Account' })
      await page.route('**/catalog.json', async route => {
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-gamelobby-accounts': codesBy } })
      })
      // The service takes only its own address, as a proxy in front of both would give it.
      await page.route(/\/accounts(\/settings)?$/, async route => {
        if (net.down) return route.abort()
        const request = route.request(), { host, ...headers } = await request.allHeaders(), url = new URL(request.url())
        assert.equal(headers.origin, origin)
        sent.push(url.pathname === '/accounts' ? request.postDataJSON().type : 'settings ' + request.postDataJSON().type)
        const { wait } = net
        await wait
        await route.fulfill({ response: await route.fetch({ url: service.origin + url.pathname, headers: { ...headers, origin: service.origin } }) })
      })
      page.setDefaultTimeout(8000)
      page.on('pageerror', error => { failed = true; console.error('FAIL  account', error.message) })
      page.on('console', message => said.push(message.text()))
      await page.goto(base)
      if (!beside) await enterName(page, name)
      // Whoever is there already keeps the keyboard where it is.
      const settings = async () => { if (!await account.isVisible()) await toPart(page, 'Account') }
      const status = async (text: string | RegExp) => { await settings(); await account.getByRole('status').filter({ hasText: text }).waitFor() }
      const focused = () => page.evaluate(() => { const at = document.activeElement!; return at.id || `${at.tagName} ${at.textContent}` })
      const kept = () => page.evaluate(() => JSON.parse(localStorage.getItem('gamelobby.profile')!) as Record<string, unknown>)
      const star = async (game: string) => { await page.locator('.rail .games').click(); await page.getByRole('button', { name: `Favorite ${game}` }).first().click() }
      const theme = async (name: string) => { await toPart(page, 'General'); await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name }).check() }
      /** In the part of Settings about one game. */
      const colour = async () => { await toPart(page, 'Game settings', 'Arena'); return page.getByLabel('Armour colour') }
      const motion = async () => { await toPart(page, 'Game settings', 'Arena'); return page.getByRole('switch', { name: 'Tool sway and bob' }) }
      const rows = () => account.locator('fieldset').evaluateAll(rows => rows.map(row => [row.querySelector('legend'), ...row.querySelectorAll('span')].map(part => part!.textContent)))
      const pick = (row: string, side: RegExp) => account.getByRole('group', { name: row, exact: true }).getByRole('radio', { name: side }).check()
      async function signIn(email = address) {
        elapsed += 60_000
        await settings()
        await account.getByLabel('Email address').fill(email)
        await page.keyboard.press('Enter')
        await account.getByLabel('Code', { exact: true }).waitFor()
        assert.equal(await focused(), 'account-code', 'the keyboard goes along to the code')
      }
      const enter = async () => {
        await account.getByLabel('Code', { exact: true }).fill(codes.at(-1)!)
        await button(account, 'Sign in').click()
        await account.getByText(/^Signed in until \d\d:\d\d$/).waitFor()
        assert.equal(await focused(), 'account-session')
        await account.locator('#account-session:focus').waitFor()
      }
      return { page, account, sent, net, settings, status, focused, kept, star, theme, colour, motion, rows, pick, signIn, enter, sync: account.getByRole('switch', { name: 'Sync settings on this device' }) }
    }
    try {
      const one = await device('Morgan', undefined, 'terminal'), two = await device('Morgan')
      await one.star('Signal')
      await one.theme('Dark')
      await (await one.colour()).selectOption('Sky')
      await one.settings()
      // On phones the section chooser replaces the title, even when the page is short.
      await one.page.setViewportSize({ width: 390, height: 844 })
      await one.page.locator('.sections .jump').waitFor()
      const gap = await one.account.evaluate(card => card.getBoundingClientRect().top - document.querySelector('.sections')!.getBoundingClientRect().bottom)
      assert.ok(gap > 0 && gap <= 24, `the account should follow the chooser, gap was ${gap}px`)
      await one.account.getByText('The trial sends no mail. Use a made-up address that ends in @example.test, such as player@example.test.').waitFor()
      assert.equal(await one.account.getByLabel('Email address').getAttribute('autocomplete'), 'off')
      await one.account.getByLabel('Email address').fill('sample@example.invalid')
      await button(one.account, 'Ask for a code').click()
      await one.account.getByRole('alert').filter({ hasText: 'This trial only takes an address that ends in @example.test' }).waitFor()
      await one.signIn()
      await one.account.getByText('This trial sends no mail. Look for a code of eight digits in the terminal window').waitFor()
      await one.account.getByLabel('Code', { exact: true }).fill(codes[0] === '00000000' ? '00000001' : '00000000')
      await one.page.keyboard.press('Enter')
      await one.account.getByRole('alert').filter({ hasText: 'That code is not right or no longer works.' }).waitFor()
      await one.enter()
      const before = await one.kept()
      assert.deepEqual(one.sent, ['request', 'verify', 'verify'], 'signing in moves no settings')
      assert.equal(await one.sync.isChecked(), false)

      // The first sync shows what this device has and sends nothing yet.
      await one.sync.click()
      await one.status('This device and your account differ.')
      assert.deepEqual(await one.rows(), [['Theme', 'This device Dark', 'My account System'], ['Favorites', 'This device Signal', 'My account None'], ['Arena: Armour colour', 'This device Sky', 'My account Amber']])
      assert.deepEqual(one.sent.slice(3), ['settings read'])
      assert.equal(await button(one.account, 'Keep these').isEnabled(), false)
      await one.account.getByRole('status').filter({ hasText: '3 choices left' }).waitFor()
      await one.pick('Theme', /This device/)
      await one.pick('Favorites', /This device/)
      await one.account.getByRole('status').filter({ hasText: '1 choice left' }).waitFor()
      await button(one.account, 'All from this device').click()
      await one.account.getByText('1 choice left').waitFor({ state: 'detached' })
      await button(one.account, 'Keep these').click()
      await one.status('This device and your account are the same.')
      assert.equal(await one.focused(), 'account-outcome', 'the keyboard follows the result when the question leaves')
      const visible = await one.account.locator('#account-outcome:focus').evaluate(note => {
        const { top, bottom } = note.getBoundingClientRect()
        return top >= 0 && bottom <= innerHeight && note.clientHeight > 1
      })
      assert.ok(visible, 'the focused result is on screen')
      await one.page.setViewportSize({ width: 1280, height: 800 })
      assert.deepEqual(await one.kept(), before)

      // Sync in one window starts nothing in another. What another window changed is a question, because another account can be behind it.
      const beside = await device('Morgan', one.page)
      await beside.signIn(other)
      await beside.enter()
      assert.equal(await beside.sync.isChecked(), false)
      await one.theme('Light')
      await one.status('This device and your account are the same.')
      assert.equal(await beside.page.evaluate(() => document.documentElement.dataset.theme), 'light')
      assert.deepEqual(beside.sent, ['request', 'verify'])
      await beside.sync.click()
      await beside.status('This device and your account differ.')
      await button(beside.account, 'All from this device').click()
      await button(beside.account, 'Keep these').click()
      await beside.status('This device and your account are the same.')
      await one.theme('Dark')
      await beside.status('This device and your account differ.')
      assert.deepEqual(await beside.rows(), [['Theme', 'This device Dark', 'My account Light']])
      assert.equal(beside.sent.filter(type => type === 'settings update').length, 1)
      await beside.page.close()

      // Another device has its own choices, and takes some of each.
      await two.star('Arena')
      await two.theme('Light')
      await (await two.motion()).uncheck()
      await two.signIn()
      await two.account.getByText('Look in your mail for a code of eight digits.').waitFor()
      await two.enter()
      const own = await two.kept()
      await two.sync.click()
      await two.status('This device and your account differ.')
      assert.deepEqual(await two.rows(), [['Theme', 'This device Light', 'My account Dark'], ['Favorites', 'This device Arena', 'My account Signal', 'Both All 2'],
        ['Arena: Armour colour', 'This device Amber', 'My account Sky'], ['Arena: Tool sway and bob', 'This device Off', 'My account On']])
      assert.deepEqual(await two.kept(), own, 'nothing changes before the answer')
      for (const [row, side] of [['Theme', /^My account/], ['Favorites', /^Both/], ['Arena: Armour colour', /^My account/], ['Arena: Tool sway and bob', /^This device/]] as const) await two.pick(row, side)
      await button(two.account, 'Keep these').click()
      await two.status('This device and your account are the same.')
      assert.equal(await two.page.evaluate(() => document.documentElement.dataset.theme), 'dark')
      assert.equal(await (await two.colour()).inputValue(), 'sky')
      assert.deepEqual((await two.kept()).favorites, ['signal', 'arena'])

      // The first device writes without knowing that. It hears only about what really differs.
      await one.theme('System')
      await one.status('This device and your account differ.')
      assert.deepEqual(await one.rows(), [['Favorites', 'This device Only the 1 in both', 'My account Arena and 1 in both'], ['Arena: Tool sway and bob', 'This device On', 'My account Off']])
      await button(one.account, 'All from my account').click()
      await button(one.account, 'Keep these').click()
      await one.status('This device and your account are the same.')
      assert.equal(await (await one.motion()).isChecked(), false)

      // Without the service the player goes on, hears it once, and nothing is lost on either side.
      two.net.down = true
      await two.star('Signal')
      const aside = two.page.getByText('This device is not in sync with your account right now.')
      await aside.waitFor()
      // An open tab covers the page, and not this.
      await openGame(two.page, 'Signal')
      await two.page.locator('.documents').filter({ has: aside }).waitFor()
      await two.page.keyboard.press('Escape')
      await two.page.locator('.documents').waitFor({ state: 'detached' })
      await button(two.page, 'Dismiss').click()
      await createParty(two.page, 'Signal')
      await heading(two.page, 'Your party').waitFor()
      await (await two.colour()).selectOption('Mint')
      await two.status('Not in sync right now')
      await two.page.locator('.rail .history').click()
      await heading(two.page, 'History').waitFor()
      assert.equal(await aside.count(), 0, 'once is enough')
      await two.settings()
      two.net.down = false
      await button(two.account, 'Try now').click()
      await two.status('This device and your account differ.')
      assert.deepEqual(await two.rows(), [['Theme', 'This device Dark', 'My account System']], 'only what the other device chose meanwhile')
      await two.pick('Theme', /^My account/)
      await button(two.account, 'Keep this').click()
      await two.status('This device and your account are the same.')
      await one.settings()
      await button(one.account, 'Check now').click()
      await one.status('This device and your account differ.')
      assert.deepEqual(await one.rows(), [['Favorites', 'This device Signal and 1 in both', 'My account Only the 1 in both'], ['Arena: Armour colour', 'This device Sky', 'My account Mint']])
      await button(one.account, 'All from my account').click()
      await button(one.account, 'Keep these').click()
      await one.status('This device and your account are the same.')

      // Off means off, and everything stays.
      const all = await two.kept()
      await two.sync.click()
      await two.status('Sync is off.')
      const count = two.sent.length
      await two.theme('Light')
      assert.deepEqual(await two.kept(), { ...all, theme: 'light' })
      assert.equal(two.sent.length, count)

      // Erasing asks first and leaves the devices alone.
      const held = await one.kept()
      await button(one.account, 'Erase').click()
      assert.ok(!one.sent.includes('settings erase'))
      let answer = () => {}
      one.net.wait = new Promise(done => { answer = done })
      await button(one.account, 'Erase them now?').click()
      await one.status('Waiting for the account service.')
      assert.ok(await one.sync.isDisabled() && !await one.sync.isChecked(), 'an erase cannot be undone by sync meanwhile')
      answer()
      await one.status('Your account stores no settings any more.')
      assert.equal(await one.sync.isChecked(), false)
      assert.equal(await one.sync.isEnabled(), true)
      assert.deepEqual(await one.kept(), held)
      await two.settings()
      await two.sync.click()
      await two.status('This device and your account differ.')
      assert.deepEqual((await two.rows()).map(([name, , account]) => [name, account]), [['Theme', 'My account System'], ['Favorites', 'My account None'], ['Arena: Armour colour', 'My account Amber'], ['Arena: Tool sway and bob', 'My account On']], 'no device fills the account again by itself')

      // A sign-out that the service did not hear is not called done.
      two.net.down = true
      await button(two.account, 'Sign out').click()
      await two.account.getByText('The account service did not confirm the sign-out.').waitFor()
      assert.equal(await two.focused(), 'account-unconfirmed')
      two.net.down = false
      await button(two.account, 'Try again').click()
      await two.status('You are signed out.')
      assert.equal(await two.focused(), 'account-news')
      assert.deepEqual(await two.kept(), { ...all, theme: 'light' })
      // The sign-in lasts as long as the page.
      await one.page.reload()
      await one.settings()
      await one.account.getByLabel('Email address').waitFor()

      for (const { page } of [one, two]) said.push(page.url(), await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])))
      const seen = said.join('\n')
      assert.ok(![address, other, ...codes].some(secret => seen.includes(secret)) && !/[a-f0-9]{64}/.test(seen), 'no address, code or credential is in storage, in the link or in a log')
    } finally {
      await service.close()
      await close()
    }
  },

  async party({ create }) {
    const host = await create('Morgan')
    await button(host, 'Copy link').click()
    await button(host, 'Copied').waitFor()
    if (engine === 'chromium') assert.equal(await host.evaluate(() => navigator.clipboard.readText()), await host.getByLabel('Invite link').inputValue())
    const guest = await invite(host, 'River')

    const target = host.getByRole('spinbutton', { name: 'Target' })
    await target.fill('99')
    await target.press('Enter')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('8', { exact: true }).waitFor()
    await target.press('ArrowDown')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('7', { exact: true }).waitFor()
    await target.fill('4')
    await target.press('ArrowUp')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('5', { exact: true }).waitFor()
    await target.fill('2')
    await target.press('Tab')
    await guest.locator('.setting', { hasText: 'Target' }).getByText('2', { exact: true }).waitFor()
    assert.equal(await guest.getByRole('spinbutton', { name: 'Target' }).count(), 0, 'a guest cannot edit the rules')
    assert.equal(await button(guest, 'Launch').count(), 0)

    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    assert.equal(await game(guest).locator('body').getAttribute('data-rules'), '{"goal":2}')
    await game(guest).getByText('Tap').click()
    await host.locator('.tally', { hasText: 'River' }).getByText('1').waitFor()
    await game(guest).getByText('Tap').click()
    await heading(guest, 'You win').waitFor()
    await heading(host, 'River wins').waitFor()
    assert.deepEqual(await host.locator('.scores tbody tr').first().locator('th, td').allTextContents(), ['River', '2', '2'])
    // This game reports nothing about whoever lost. That is no zero.
    const taps = host.getByRole('row', { name: /Morgan/ }).getByRole('cell', { name: 'Not reported', exact: true })
    assert.equal(await taps.count(), 1)
    assert.deepEqual(await taps.locator('span').evaluateAll(parts => parts.map(part => [part.ariaHidden, part.getBoundingClientRect().width > 2])), [['true', true], [null, false]])
    // Each device keeps its own result, and nothing about anyone else.
    const rows = (page: Page) => page.locator('.rounds li')
    for (const [page, outcome, score] of [[host, 'Lost', '0'], [guest, 'Won', '2']] as const) {
      await button(page, 'History').click()
      await rows(page).filter({ hasText: outcome }).filter({ hasText: 'Relay' }).filter({ hasText: 'Score ' + score }).waitFor()
      const stored = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('gamelobby.round.'))![1] as string)
      assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ['at', 'game', 'map', 'outcome', 'score', 'stats'])
      assert.doesNotMatch(stored, /Morgan|River|join|http/)
      await toPage(page, 'party')
    }
    await button(host, 'Rematch').click()
    await Promise.all([playing(host), playing(guest)])
    await host.getByRole('timer').getByText('0:02').waitFor()
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await heading(guest, "Morgan's party").waitFor()
    await toDownloads(guest)
    await button(host, 'History').click()
    assert.equal(await rows(host).count(), 1, 'a round that was cut short does not count')
    await button(host, 'Clear history').click()
    await button(host, 'Clear all?').click()
    await rows(host).waitFor({ state: 'detached' })
    assert.equal(await host.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('gamelobby.round.')).length), 0)
    const files = guest.getByRole('region', { name: 'Downloads' })
    await files.getByText(/MB$/).waitFor()
    await button(guest, 'Clear game files').click()
    await button(guest, 'Clear all?').click()
    await files.getByText('None', { exact: true }).waitFor()
    assert.equal(await guest.locator('iframe').count(), 0)
  },

  async removes({ create }) {
    const host = await create('Morgan', 'Orbit'), guest = await invite(host, 'River'), third = await invite(host, 'Kit')
    const players = button(host, 'Players'), panel = host.getByRole('complementary', { name: 'Players' })
    const remove = async (name: string) => {
      await button(host, 'Remove ' + name).click()
      await button(host, `Remove ${name}?`).click()
    }
    await chooseMap(host, 'Double', 1)
    await third.locator('.stage', { hasText: 'Orbit' }).getByText('Double', { exact: true }).waitFor()
    await button(host, 'Launch').click()
    await Promise.all([host, guest, third].map(playing))
    assert.equal(await button(guest, 'Players').count(), 0, 'only the host removes somebody')
    await game(third).locator('body').evaluate(body => { body.dataset.same = 'yes' })
    await players.click()
    await panel.getByText('Somebody you remove can come back with an invitation that still works.').waitFor()
    assert.equal(await panel.getByText('This round needs everyone who plays').count(), 0, 'two can go on')
    assert.equal(await panel.getByRole('button', { name: /^Remove/ }).count(), 2, 'nobody removes themselves')
    await remove('River')
    await guest.getByText('The host removed you from the room.').waitFor()
    assert.equal(await guest.locator('iframe').count(), 0)
    await panel.locator('.members li', { hasText: 'River' }).waitFor({ state: 'detached' })
    assert.equal(await host.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Players', 'the keyboard stays in the panel')
    await panel.getByText('This round needs everyone who plays, so it ends when one of them goes.').waitFor()
    assert.equal(await game(third).locator('body').getAttribute('data-same'), 'yes', 'the round of the others goes on')
    await remove('Kit')
    await third.getByText('The host removed you from the room.').waitFor()
    await heading(host, 'Your party').waitFor()
    await host.getByText('Too few players remain to continue.').waitFor()
    await invite(host, 'River')
    await invite(host, 'Kit')
    // A leader who sits out removes from the party page, and reads the same there.
    await button(host, 'Sit out').click()
    // A round that starts from an older choice of places is refused.
    await host.locator('.apart li').filter({ hasText: 'Morgan' }).waitFor()
    const ends = host.locator('.members').getByText('This round needs everyone who plays, so it ends when one of them goes.')
    assert.equal(await ends.count(), 0, 'no round runs yet')
    await button(host, 'Launch').click()
    await heading(host, 'Playing now').waitFor()
    await ends.waitFor()
    await remove('Kit')
    await host.getByText('Too few players remain to continue.').waitFor()
    await ends.waitFor({ state: 'detached' })
  },

  async removesWhileLoading({ create }) {
    const host = await create('Morgan'), guest = await invite(host, 'River')
    await button(guest, 'Sit out').click()
    await host.locator('.apart li').filter({ hasText: 'River' }).waitFor()
    // Keep the host in the loading screen until the last guest has left.
    const waiting = new Promise<Route>(hold => void host.route(url => url.pathname.startsWith('/play/'), hold, { times: 1 }))
    await button(host, 'Launch').click()
    const game = await within(waiting, 'Opening the game')
    try {
      await button(host, 'Players').click()
      await button(host, 'Remove River').click()
      await button(host, 'Remove River?').click()
      await guest.getByText('The host removed you from the room.').waitFor()
      await host.locator('.members li', { hasText: 'River' }).waitFor({ state: 'detached' })
      await button(host.locator('.sheet'), 'Close').click()
      await host.locator('#open-players').waitFor({ state: 'detached' })
      await host.waitForFunction(() => document.activeElement?.id === 'open-preferences', null, { timeout: 3000 })
    } finally {
      await game.continue()
    }
    await playing(host)
  },

  async places({ open }) {
    // Friends gather first. Nobody needs to know yet what they will play.
    const host = await open('Morgan')
    await toPage(host, 'party')
    await button(host, 'Create party').click()
    await heading(host, 'What will you play?').waitFor()
    const guest = await invite(host, 'River'), third = await invite(host, 'Kit')
    await guest.getByText('Everyone can pick. Morgan starts the round.').waitFor()
    assert.equal(await button(host, 'Launch').count(), 0)

    const member = (page: Page, name: string) => page.locator('.members li', { hasText: name })
    const apart = (page: Page) => page.locator('.apart li')
    await guest.locator('.ideas').getByRole('button', { name: /^Orbit/ }).click()
    await host.locator('.stage .tag', { hasText: 'Orbit, picked by River' }).waitFor()
    for (const page of [host, guest, third]) await page.locator('.board header').getByText('3 of ').waitFor()

    // Whoever sits out stays in the party, and everyone sees it.
    await button(third, 'Sit out').click()
    for (const page of [host, guest]) {
      await apart(page).filter({ hasText: 'Kit' }).waitFor()
      await member(page, 'Kit').getByText('Sitting out').waitFor()
      await page.locator('.board header').getByText('2 of ').waitFor()
    }
    await third.getByText('You are sitting out.').waitFor()

    // The round runs for two. The third follows it from the party and can change nothing about it.
    await button(host, 'Launch').click()
    await Promise.all([host, guest].map(playing))
    await heading(third, 'Playing now').waitFor()
    assert.equal(await third.locator('iframe').count(), 0)
    await third.getByText('A round is running. You are sitting out.').waitFor()
    await member(third, 'River').getByText('Playing', { exact: true }).waitFor()
    // The board shows the two who started, not the places of a next round.
    await third.locator('.board header').getByText('2 players', { exact: true }).waitFor()
    assert.equal(await third.locator('.board').getByText('Kit').count(), 0)
    assert.equal(await button(third, 'Join round').count(), 0)
    await toPage(third, 'games')
    await third.locator('.rail').getByRole('button', { name: /^In your party: Morgan Playing, River Playing, Kit Sitting out$/ }).click()
    await heading(third, 'Playing now').waitFor()
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()

    // One press on an open place takes it.
    await button(third, 'Take a place').click()
    await apart(third).waitFor({ state: 'detached' })
    await host.locator('.board header').getByText('3 of ').waitFor()

    // The host moves friends, also twice in a row.
    await chooseMap(host, 'Double', 1)
    const move = (name: string) => host.getByLabel(`Move ${name}`, { exact: true }), side = (page: Page, team: string) => page.locator('.sides > div', { has: page.locator('h3', { hasText: team }) })
    await side(host, 'Sun').waitFor()
    await move('River').selectOption({ label: 'Moon' })
    await move('Kit').selectOption({ label: 'Moon' })
    for (const page of [host, guest, third]) for (const name of ['River', 'Kit']) await side(page, 'Moon').getByText(name).waitFor()
    assert.equal(await guest.locator('.move').count(), 0)
    await move('Kit').selectOption({ label: 'Not in this round' })
    await apart(third).getByText('Kit').waitFor()
    await move('Kit').selectOption({ label: 'Sun' })
    await side(third, 'Sun').getByText('Kit').waitFor()

    // With the keyboard, whoever moved stays in view in a low window.
    await host.setViewportSize({ width: 640, height: 360 })
    for (const team of ['Moon', 'Sun']) {
      await move('Kit').focus()
      // Firefox shows the focus only after a key that moves it.
      await host.keyboard.press(`Shift+${tabKey}`)
      await host.keyboard.press(tabKey)
      await host.keyboard.press(team[0]!)
      await side(host, team).getByText('Kit').waitFor()
      assert.equal(await host.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Move Kit')
      assert.ok(await inView(move('Kit')), 'the keyboard is where it can be seen')
    }
    await host.setViewportSize({ width: 1280, height: 800 })

    // The host can sit out as well, start the round for the others and end it from the party.
    const fourth = await invite(host, 'Ash')
    await button(host, 'Sit out').click()
    await apart(host).filter({ hasText: 'Morgan' }).waitFor()
    await button(host, 'Launch').click()
    await Promise.all([guest, third, fourth].map(playing))
    await heading(host, 'Playing now').waitFor()
    await host.locator('.board header').getByText('3 players', { exact: true }).waitFor()
    // Who leaves halfway keeps a score, and no longer counts as somebody who plays.
    await fourth.goto('about:blank')
    await host.locator('.board header').getByText('2 players', { exact: true }).waitFor()
    await host.locator('.board tr', { hasText: 'Ash left' }).waitFor()
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await button(guest, 'Sit out').waitFor()
    await button(host, 'Join round').click()
    await host.locator('.board header').getByText('3 of ').waitFor()
  },

  /** Friends line up what they want to play, the host keeps the order, and the party goes from one round to the next. */
  async queue({ create }) {
    const host = await create('Morgan')
    const guest = await invite(host, 'River'), third = await invite(host, 'Kit')
    const all = [host, guest, third]
    const next = (page: Page) => page.locator('.queue li b').allTextContents()
    const agree = async (...maps: string[]) => {
      for (const page of all) await page.waitForFunction(maps => JSON.stringify([...document.querySelectorAll('.queue li b')].map(row => row.textContent)) === maps, JSON.stringify(maps))
    }
    const stage = (name: string) => Promise.all(all.map(page => page.locator('.stage h2', { hasText: name }).waitFor()))
    await stage('Relay')
    await guest.getByText('Everyone can add a game.').waitFor()

    // A guest can replace the selected game between the host pressing a button and letting go.
    for (const action of ['Launch', 'Remove Relay from the queue']) {
      await openGame(guest, 'Signal')
      const current = button(host, action)
      assert.ok(await current.isEnabled())
      await current.hover()
      const held = await current.elementHandle()
      await host.mouse.down()
      await button(guest, 'Play Double next').click()
      await stage('Double')
      await host.mouse.up()
      assert.equal(await held.evaluate(node => node.isConnected), false, action + ' belongs to the old round')
      await held.dispose()
      await guest.locator('.stage').getByRole('button', { name: 'Remove Double from the queue' }).click()
      await stage('Relay')
      await agree()
    }

    // The host can take the only round back. A list of maps that was open then does not return with the next one.
    await button(host, 'Remove Relay from the queue').click()
    await guest.locator('.stage').waitFor({ state: 'detached' })
    await openGame(guest, 'Signal')
    await button(guest, 'Play Double next').click()
    await stage('Double')
    await button(host, 'Change game or map').click()
    await host.locator('.picker').waitFor()
    await guest.locator('.stage').getByRole('button', { name: 'Remove Double from the queue' }).click()
    await host.locator('.picker').waitFor({ state: 'detached' })
    await openGame(host, 'Signal')
    await button(host, 'Play Relay next').click()
    await stage('Relay')
    assert.equal(await host.locator('.picker').count(), 0)

    // What a friend picks while the host looks at the list is not replaced by a choice from before.
    await button(host, 'Change game or map').click()
    const picker = host.locator('.picker')
    await picker.locator('label').last().click()
    await openGame(guest, 'Signal')
    await button(guest, 'Play Double next').click()
    await picker.getByText('The next map is now Double. Choose again to replace it.').waitFor()
    await button(host, 'Use this map').click()
    await picker.waitFor({ state: 'detached' })
    await host.locator('.stage .tag', { hasText: 'Signal, picked by River' }).waitFor()
    // Whoever picked it can take it back, and the round before comes back.
    await guest.locator('.stage').getByRole('button', { name: 'Remove Double from the queue' }).click()
    await agree()
    assert.equal(await host.locator('.stage .tag', { hasText: 'picked by' }).count(), 0)

    // Adding at the end keeps the player where they look around.
    await openGame(guest, 'Signal')
    for (const name of ['Relay', 'Double']) await button(guest, `Add ${name} to the queue`).click()
    await guest.locator('.game-page [role=status]', { hasText: 'In the queue: ' }).waitFor()
    await button(guest, 'Add Double to the queue').click()
    await guest.locator('.game-page [role=status]', { hasText: 'Double 2 times' }).waitFor()
    await toPage(guest, 'party')
    await agree('Relay', 'Double', 'Double')
    await button(guest, 'Remove Double from the queue').last().click()
    await agree('Relay', 'Double')
    await host.locator('.stage .facts', { hasText: '2 more after this' }).waitFor()
    await host.locator('.queue li', { hasText: 'Double' }).getByText('Signal, added by River').waitFor()
    assert.equal(await button(guest, 'Remove Double from the queue').count(), 1)
    assert.equal(await third.locator('.queue li button').count(), 0, 'nobody changes what somebody else added')
    assert.equal(await guest.getByRole('button', { name: /^Move .* (up|down)$/ }).count(), 0)

    // Playing something next puts it in front of everything, and the round that was there waits behind it.
    await openGame(third, 'Signal')
    await button(third, 'Play Double next').click()
    await stage('Double')
    await host.locator('.stage .tag', { hasText: 'Signal, picked by Kit' }).waitFor()
    await agree('Relay', 'Relay', 'Double')

    // The host keeps the order, and the keyboard stays with the round that moves.
    const row = (at: number) => host.locator('.queue li').nth(at)
    const down = (at: number) => row(at).getByRole('button', { name: / down$/ }), up = (at: number) => row(at).getByRole('button', { name: /^(Move .* up|Play .* first)$/ })
    await down(0).focus()
    for (const at of [0, 1]) {
      await host.keyboard.press('Enter')
      await host.waitForFunction(at => document.querySelectorAll('.queue li')[at]!.contains(document.activeElement), at + 1)
      assert.ok(await inView(host.locator(':focus')), 'the round that moves down stays above the bar')
    }
    await host.setViewportSize({ width: 640, height: 360 })
    await agree('Relay', 'Double', 'Relay')
    await up(2).focus()
    await host.keyboard.press('Enter')
    await agree('Relay', 'Relay', 'Double')
    await up(2).focus()
    await host.keyboard.press('Enter')
    await agree('Relay', 'Double', 'Relay')
    assert.equal(await up(1).evaluate(node => node === document.activeElement), true)
    assert.ok(await inView(up(1)))
    await down(1).press('Enter')
    await agree('Relay', 'Relay', 'Double')
    // At the end there is no way down, so the keyboard takes the way up.
    assert.equal(await up(2).evaluate(node => node === document.activeElement), true)
    await button(host, 'Play Relay first').first().press('Enter')
    await stage('Relay')
    await agree('Double', 'Relay', 'Double')
    await button(host, 'Remove Double from the queue').first().press('Enter')
    await agree('Relay', 'Double')
    assert.equal(await host.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Remove Relay from the queue')
    await host.setViewportSize({ width: 1280, height: 800 })

    // A round that ends brings the next one. The host can stop that, and start it by hand.
    const tap = async () => {
      await Promise.all(all.map(playing))
      for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
    }
    const counting = (page: Page) => page.locator('.launch').getByText('The next round starts automatically.')
    await host.getByRole('switch', { name: 'Start the next round automatically' }).check()
    await button(host, 'Launch').click()
    await tap()
    await Promise.all(all.map(page => counting(page).waitFor()))
    await stage('Relay')
    await agree('Double')
    await button(host, 'Launch now').waitFor()
    assert.ok(await button(host, 'Change game or map').isDisabled(), 'a window in front would hide Stop')
    for (const size of [{ width: 720, height: 320 }, { width: 640, height: 240 }, { width: 1280, height: 800 }]) {
      await host.setViewportSize(size)
      for (const name of ['Stop', 'Launch now']) assert.ok(await inView(button(host, name)), `${name} is there in time at ${size.width} by ${size.height}`)
    }
    // The seconds go on while somebody looks around.
    const seconds = (page: Page) => page.locator('.countdown').textContent().then(Number)
    await host.waitForFunction(() => Number(document.querySelector('.countdown')?.textContent) <= 8)
    await host.locator('.rail').getByRole('button', { name: 'Games' }).click()
    await host.locator('.content').getByText('The next round starts automatically.').waitFor()
    assert.ok(await seconds(host) <= 8)
    assert.equal(await button(host, 'Stop').count(), 1)
    await toPage(host, 'party')
    assert.ok(await seconds(host) <= 8)
    assert.equal(await button(guest, 'Stop').count(), 0)
    await button(host, 'Stop').click()
    await Promise.all(all.map(page => counting(page).waitFor({ state: 'detached' })))
    assert.equal(await host.getByRole('switch', { name: 'Start the next round automatically' }).isChecked(), false)
    await host.getByRole('switch', { name: 'Start the next round automatically' }).check()
    await third.getByRole('radio', { name: 'Players' }).check()
    await button(third, 'Sit out').click()
    await button(host, /^(Launch|Rematch)$/).click()

    // What a friend picks during a round comes right after it, before what was there.
    await Promise.all([host, guest].map(playing))
    await openGame(third, 'Signal')
    await button(third, 'Play Relay next').click()
    await third.locator('.game-page [role=status]', { hasText: 'In the queue: Relay, Double.' }).waitFor()
    await toPage(third, 'party')
    assert.deepEqual(await next(third), ['Relay', 'Double'])
    for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
    await counting(host).waitFor()
    await third.getByText('The next round starts automatically, without you.').waitFor()
    await stage('Relay')
    await agree('Double')
    // Nobody touches anything now.
    await Promise.all([host, guest].map(playing))
    // This map had room as well. A friend who sat out can still settle for the next round.
    await button(third, 'Wait for a place').click()
    await third.getByText('A round is running. You are waiting for a place.').waitFor()
    for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
    await Promise.all([host, guest, third].map(playing))
  },

  /** Launch, Skip and Stop belong to one round. The keyboard goes on with what takes their place, and a key that was already down does nothing there. */
  async queueKeys({ create }) {
    const host = await create('Morgan')
    const guest = await invite(host, 'River'), third = await invite(host, 'Kit')
    const all = [host, guest, third]
    const stage = (name: string) => Promise.all(all.map(page => page.locator('.stage h2', { hasText: name }).waitFor()))
    const focus = () => host.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent?.slice(0, 60))
    const seats = (count: number) => host.locator('.board header').getByText(`${count} of `).waitFor()
    /** Everyone has the same queue, and what the host did by accident would have arrived. */
    const agree = async (...maps: string[]) => {
      for (const page of all) await page.waitForFunction(maps => JSON.stringify([...document.querySelectorAll('.queue li b')].map(row => row.textContent)) === maps, JSON.stringify(maps))
    }
    const add = async (...names: string[]) => {
      await openGame(guest, 'Signal')
      for (const name of names) await button(guest, name).click()
      await toPage(guest, 'party')
    }
    const repeat = async (key: string) => { for (let times = 0; times < 4; times++) await host.keyboard.down(key) }

    // Every friend who sits out or joins makes another round of it.
    await stage('Relay')
    for (const key of ['', 'Space', 'Enter']) {
      for (const [name, count] of [['Sit out', 2], ['Join round', 3]] as const) {
        // Enter acts when it goes down, so it was already held before the host got here.
        if (key === 'Enter') await host.getByRole('heading', { name: 'Your party' }).focus()
        else await button(host, 'Launch').focus()
        if (key) await host.keyboard.down(key)
        if (key === 'Enter') await button(host, 'Launch').focus()
        await button(guest, name).click()
        await seats(count)
        assert.equal(await focus(), 'Launch', `${name} with ${key || 'nothing'} held`)
        if (key) {
          await repeat(key)
          await host.keyboard.up(key)
        }
      }
    }
    await add('Add Double to the queue')
    await agree('Double')
    assert.equal(await focus(), 'Launch')

    // One press skips one round, however long it lasts. The next press is for the next round.
    await add('Add Relay to the queue', 'Add Double to the queue')
    await agree('Double', 'Relay', 'Double')
    await button(host, 'Skip Relay').focus()
    await host.keyboard.down('Enter')
    await stage('Double')
    assert.equal(await focus(), 'Skip Double')
    await repeat('Enter')
    await host.keyboard.up('Enter')
    await add('Add Double to the queue')
    await agree('Relay', 'Double', 'Double')
    // A friend puts another round in front while Space is down.
    await host.keyboard.down('Space')
    await add('Play Relay next')
    await stage('Relay')
    assert.equal(await focus(), 'Skip Relay')
    await repeat('Space')
    await host.keyboard.up('Space')
    await agree('Double', 'Relay', 'Double', 'Double')
    await host.keyboard.press('Space')
    await stage('Double')
    await host.keyboard.press('Enter')
    await stage('Relay')
    await agree('Double', 'Double')

    // The second click of a double click is not for the round that comes up. A calm second click is.
    const twice = async (control: Locator, between: () => Promise<unknown>) => {
      await control.hover()
      for (const clickCount of [1, 2]) {
        await host.mouse.down({ clickCount })
        await host.mouse.up({ clickCount })
        await between()
      }
    }
    await twice(button(host, 'Skip Relay'), () => stage('Double'))
    await agree('Double')
    await add('Add Relay to the queue', 'Add Relay to the queue')
    await agree('Double', 'Relay', 'Relay')
    await twice(host.locator('.queue li').nth(1).getByRole('button', { name: 'Remove Relay from the queue' }), () => agree('Double', 'Relay'))
    await agree('Double', 'Relay')
    await button(host, 'Skip Double').click()
    await agree('Relay')
    await button(host, 'Skip Double').click()
    await stage('Relay')
    await agree()
    // Without another round there is no button to go to.
    await button(host, 'Remove Relay from the queue').press('Enter')
    await host.locator('.stage').waitFor({ state: 'detached' })
    assert.equal(await focus(), 'Your party')

    // Stop turns automatic starts off. The keyboard then rests beside Launch, so pressing again starts nothing.
    await add('Play Relay next')
    await add(...Array(3).fill('Add Relay to the queue'))
    await agree('Relay', 'Relay', 'Relay')
    const auto = host.getByRole('switch', { name: 'Start the next round automatically' })
    const round = async () => {
      await auto.check()
      await button(host, /^(Launch|Rematch)$/).click()
      await Promise.all(all.map(playing))
      for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
      await host.locator('.launch').getByText('The next round starts automatically. Stop turns this off.').waitFor()
    }
    await round()
    await button(host, 'Stop').focus()
    await host.keyboard.down('Enter')
    await button(host, 'Stop').waitFor({ state: 'detached' })
    assert.match((await focus())!, /^Ready to launch/)
    await repeat('Enter')
    await host.keyboard.up('Enter')
    await host.keyboard.press('Enter')
    await host.keyboard.press('Space')
    assert.equal(await auto.isChecked(), false)
    await add('Add Double to the queue')
    await agree('Relay', 'Relay', 'Double')

    // On another page the keyboard goes to the top of it.
    await round()
    await host.locator('.rail').getByRole('button', { name: 'Games' }).click()
    await host.locator('.content').getByText('Stop turns this off.').waitFor()
    await button(host, 'Stop').press('Enter')
    await button(host, 'Stop').waitFor({ state: 'detached' })
    assert.equal(await host.evaluate(() => document.activeElement?.localName), 'h1')
    await toPage(host, 'party')

    // A friend who changes places stops only this countdown, and everyone reads why.
    await round()
    await button(host, 'Launch now').focus()
    await host.keyboard.down('Space')
    await guest.getByRole('radio', { name: 'Players' }).check()
    await button(guest, 'Sit out').click()
    await Promise.all(all.map(page => page.getByText('The countdown stopped because the party changed.').waitFor()))
    assert.match((await focus())!, /^(Launch|Rematch)$/)
    await repeat('Space')
    await host.keyboard.up('Space')
    assert.equal(await auto.isChecked(), true)
    await add('Add Relay to the queue')
    await agree('Double', 'Relay')
    await host.keyboard.press('Enter')
    await Promise.all([host, third].map(playing))
  },

  /** Whoever stops a countdown stops the press on Launch now with it. Everyone who saw the seconds reads why, wherever they look around. */
  async stopped() {
    const { create, close } = await serve(4, 'modes')
    try {
      const host = await create('Morgan', 'Dash'), guest = await invite(host, 'River'), third = await invite(host, 'Kit')
      const all = [host, guest, third]
      const starts = 'The next round starts automatically', why = 'The countdown stopped because the party changed.'
      const go = (page: Page, name: 'Games' | 'Settings' | 'Party') => toPage(page, name.toLowerCase())
      const told = (page: Page) => page.locator('.content > .unsaved [role=status]')
      const add = async () => {
        const rows = host.locator('.queue li'), before = await rows.count()
        await openGame(guest, 'Dash')
        await button(guest, 'Add Relay to the queue').click()
        await rows.nth(before).waitFor()
      }
      const round = async () => {
        await add()
        await button(host, /^(Launch|Rematch)$/).click()
        await Promise.all(all.map(playing))
        await game(guest).getByText('Tap').click({ clickCount: 2 })
        await host.locator('.launch').getByText(starts).waitFor()
      }
      /** Kit goes to the other side, and nobody changes places. */
      const swap = async () => {
        await third.getByRole('radio', { name: 'Players' }).check()
        await button(third, /^Join (Sun|Moon)$/).first().click()
        await host.locator('.launch').getByText(starts).waitFor({ state: 'detached' })
      }
      await host.locator('#party-mode').selectOption('pairs')
      await add()
      await host.getByRole('switch', { name: 'Start the next round automatically' }).check()

      // Space was down on Launch now when Kit changed sides.
      await round()
      await go(guest, 'Games')
      await told(guest).getByText(starts).waitFor()
      await button(host, 'Launch now').focus()
      await host.keyboard.down('Space')
      await swap()
      for (let times = 0; times < 4; times++) await host.keyboard.down('Space')
      await host.keyboard.up('Space')
      await host.waitForTimeout(500)
      assert.equal(await host.locator('iframe').count(), 0, 'a key from before the countdown stopped starts nothing')
      assert.match((await host.evaluate(() => document.activeElement!.textContent))!, /^(Launch|Rematch)$/)

      // River reads why in the same place. It is the same live text, and the keyboard stays where it was.
      await round()
      await go(guest, 'Games')
      const live = (await told(guest).elementHandle())!, search = guest.getByRole('searchbox')
      await told(guest).getByText(starts).waitFor()
      await search.focus()
      await swap()
      await told(guest).getByText(why).waitFor()
      assert.equal(await live.evaluate(node => node.isConnected), true)
      assert.equal(await guest.locator('.countdown').count(), 0)
      assert.equal(await search.evaluate(node => node === document.activeElement), true)
      await go(guest, 'Settings')
      await told(guest).getByText(why).waitFor()
      // Morgan read it in the party, and so did River from here on.
      await host.getByText(why).waitFor()
      for (const page of [host, guest]) {
        await go(page, 'Party')
        await page.getByText(why).waitFor()
        await go(page, 'Games')
        assert.equal(await told(page).count(), 0)
        await go(page, 'Party')
      }

      // The first press after that counts. A new countdown replaces the reason, and the host who stops it needs none.
      await round()
      await go(host, 'Games')
      await button(host, 'Stop').focus()
      await swap()
      await told(host).getByText(why).waitFor()
      assert.equal(await host.evaluate(() => document.activeElement?.localName), 'h1')
      await go(host, 'Party')
      await round()
      await go(host, 'Games')
      await told(host).getByText(starts).waitFor()
      await button(host, 'Stop').click()
      await told(host).waitFor({ state: 'detached' })
      await go(host, 'Party')
      await host.getByRole('switch', { name: 'Start the next round automatically' }).check()

      // A number that was still being typed stops the countdown as the mouse goes down. That press is the host's own, so it launches.
      await round()
      await host.getByRole('spinbutton', { name: 'Target' }).fill('3')
      await button(host, 'Launch now').hover()
      await host.mouse.down()
      await host.locator('.launch').getByText(starts).waitFor({ state: 'detached' })
      await host.mouse.up()
      await Promise.all(all.map(playing))
      assert.equal(await game(host).locator('body').getAttribute('data-rules'), '{"goal":3}')
    } finally {
      await close()
    }
  },

  /** Somebody without a place can watch, also when the round already runs, and goes back to playing. */
  async watch() {
    const { create, open, close } = await serve(4, 'shown')
    try {
      const host = await create('Morgan', 'Show'), guest = await invite(host, 'River'), third = await invite(host, 'Kit')
      const watches = (page: Page) => page.locator('.matchbar').getByText('Watching', { exact: true }).waitFor()
      const seen = (page: Page, score: number) => page.frameLocator('iframe').locator(`body[data-player="watches"][data-score="${score}"]`).waitFor()
      const tap = () => game(guest).getByText('Tap').click()
      assert.equal(await button(third, 'Watch').count(), 0, 'who has a place plays')
      await button(third, 'Sit out').press('Enter')
      await button(third, 'Join round').waitFor()
      assert.equal(await third.evaluate(() => document.activeElement?.textContent), 'Join round', 'the same key takes a place back instead of watching')
      await button(third, 'Watch').press('Enter')
      await host.locator('.apart', { hasText: 'Watching' }).getByText('Kit').waitFor()
      await host.locator('.members li', { hasText: 'Kit' }).getByText('Watching').waitFor()
      await third.getByText('You will watch this round.').waitFor()
      assert.equal(await third.evaluate(() => document.activeElement?.textContent), 'Stop watching', 'the same key takes it back')
      // The second half of a double click is about the same wish. A press that began on one map says nothing about the next.
      await button(third, 'Stop watching').click()
      const over = async () => {
        const { x, y, width, height } = (await button(third, 'Watch').boundingBox())!
        await third.mouse.move(x + width / 2, y + height / 2)
      }
      await over()
      for (const clickCount of [1, 2]) {
        await third.mouse.down({ clickCount })
        await third.mouse.up({ clickCount })
        if (clickCount === 1) await button(third, 'Stop watching').waitFor()
      }
      await third.waitForTimeout(350)
      assert.equal(await button(third, 'Stop watching').count(), 1, 'a double click is one wish to watch')
      await button(third, 'Stop watching').click()
      const first = await host.locator('.stage h2').innerText()
      for (const [name, between] of [['Watch', 'Double'], ['Join round', first]] as const) {
        await button(third, name).waitFor()
        const { x, y, width, height } = (await button(third, name).boundingBox())!
        await third.mouse.move(x + width / 2, y + height / 2)
        await third.mouse.down()
        await chooseMap(host, between)
        await third.locator('.stage h2', { hasText: between }).waitFor()
        await third.mouse.up()
        await third.waitForTimeout(350)
        assert.deepEqual([await button(third, 'Watch').count(), await button(third, 'Join round').count()], [1, 1], `${name} held through a new map does nothing`)
      }
      await button(third, 'Watch').click()
      await host.locator('.members li', { hasText: 'Kit' }).getByText('Watching').waitFor()
      assert.equal(await host.getByRole('combobox', { name: 'Move Kit' }).count(), 0, 'only Kit decides to play again')
      await button(host, 'Sit out').click()
      await button(host, 'Watch').click()
      await host.getByText('Ready to launch. You will watch.').waitFor()
      await button(host, 'Join round').click()

      // Who watches can be ready before the players.
      let letGo!: () => void
      const gate = new Promise<void>(done => { letGo = done })
      await guest.route('**/files/**', async route => { await gate; await route.continue().catch(() => {}) })
      await button(host, 'Launch').click()
      await third.locator('.loading').getByText('Ready. Waiting for the others.').first().waitFor()
      letGo()
      await Promise.all([host, guest].map(playing))
      await watches(third)
      await tap()
      await seen(third, 1)
      assert.equal(await third.title(), 'Watching · GameLobby')
      // Whoever watches can read beside the round, which goes on.
      await third.locator('.matchbar .to-guide').click()
      await third.locator('.guide-panel').getByText('Tap first.').waitFor()
      await seen(third, 1)
      await button(third, 'Close guide').click()
      await third.locator('.guide-panel').waitFor({ state: 'detached' })
      // Back in the party, and watching once more, while the others play on.
      await button(third, 'Stop watching').click()
      await heading(third, /'s party$/).waitFor()
      await third.getByText('A round is running. You are sitting out.').waitFor()
      await button(third, 'Watch').click()
      await watches(third)
      await seen(third, 1)
      // After a graphics problem the games pause here, and watching again asks first.
      await game(third).locator('#graphics').click()
      await third.getByRole('alert').filter({ hasText: 'graphics problem on this device. Wait for the result or stop watching.' }).waitFor()
      await button(third, 'Stop watching').click()
      await button(third, 'Watch').click()
      await third.locator('.loading').getByRole('button', { name: 'Watch' }).click()
      await seen(third, 1)

      // A friend who comes during the round can look at it instead of waiting.
      const late = await visit('Ash', host.url())
      await button(late, 'Join party').click()
      await late.getByText('A round is in progress.').waitFor()
      // Hold the next ordinary join until we can check the keyboard focus on both sides of the refusal.
      const watch = button(late, 'Watch')
      await watch.focus()
      let release!: () => void
      const hold = new Promise<void>(resolve => { release = resolve })
      await late.routeWebSocket('**/ws*', socket => {
        const server = socket.connectToServer()
        socket.onMessage(async message => { await hold; server.send(message) })
      })
      try {
        await watch.and(late.locator('[aria-disabled="true"]')).waitFor()
        assert.ok(await watch.evaluate(node => node === document.activeElement))
      } finally { release() }
      await watch.and(late.locator(':not([aria-disabled="true"])')).waitFor()
      assert.ok(await watch.evaluate(node => node === document.activeElement))
      await late.keyboard.press('Enter')
      await watches(late)
      await seen(late, 1)
      for (let taps = 0; taps < 2; taps++) await tap()
      for (const page of [third, late]) {
        await heading(page, /'s party$/).waitFor()
        await page.locator('.board h2', { hasText: 'River wins' }).waitFor()
        await page.getByRole('radio', { name: 'Players' }).check()
      }
      await button(late, 'Join round').click()
      await host.getByRole('radio', { name: 'Players' }).check()
      await host.locator('.sides').getByText('Ash').waitFor()
      await button(third, 'Stop watching').click()
      await host.locator('.apart', { hasText: 'Sitting out' }).getByText('Kit').waitFor()

      // Nobody can watch the other game, and who wants to hears so and keeps waiting.
      await openGame(host, 'Signal')
      await button(host, 'Play Relay next').click()
      await third.locator('.stage .tag', { hasText: 'Signal' }).waitFor()
      assert.equal(await button(third, 'Watch').count(), 0)
      await button(late, 'Leave').click()
      await button(late, 'Leave the party?').click()
      await button(host, 'Launch').click()
      await Promise.all([host, guest].map(playing))
      await late.goto('about:blank')
      await late.goto(host.url())
      await button(late, 'Join party').click()
      await button(late, 'Watch').click()
      const unwatchable = late.getByText('Nobody can watch this game. We’ll try again when the round ends.')
      await unwatchable.waitFor()
      // The next tries change nothing about that.
      await late.waitForTimeout(3000)
      assert.deepEqual([await unwatchable.count(), await button(late, 'Watch').count()], [1, 0], 'the reason stays')
      await button(host, 'End match').click()
      await button(host, 'End for everyone?').click()
      await heading(late, /'s party$/).waitFor()
      await button(late, 'Sit out').waitFor()
    } finally { await close() }
  },

  /** Everybody sees who is ready and who still needs the files, and the host can launch without that. */
  async ready({ create }) {
    const host = await create('Morgan')
    const guest = await invite(host, 'River'), third = await invite(host, 'Kit')
    const all = [host, guest, third]
    const member = (page: Page, name: string, text: string | RegExp) => page.locator('.members li', { hasText: name }).locator('.state', { hasText: text }).waitFor()
    const ring = (page: Page, name: string) => page.locator('.members li', { hasText: name }).locator('.avatar.ready').count()
    for (const page of all) await member(page, 'Kit', 'Not downloaded')
    assert.equal(await button(host, 'Ready').count(), 0, 'the host launches instead')

    // Ready brings the files along, and everyone sees how far they are.
    let letGo!: () => void
    const gate = new Promise<void>(done => { letGo = done })
    await guest.route('**/files/**', async route => { await gate; await route.continue().catch(() => {}) })
    await button(guest, 'Ready').press('Enter')
    await member(host, 'River', /^Ready, downloading \d+%$/)
    await guest.getByText('You are ready. Waiting for Morgan to launch.').waitFor()
    assert.equal(await button(guest, 'Not ready').evaluate(node => node === document.activeElement), true, 'the keyboard stays there')
    letGo()
    await Promise.all(all.map(page => member(page, 'River', /^Ready$/)))
    await guest.unroute('**/files/**')
    assert.equal(await ring(third, 'River'), 1)
    await host.getByText('1 of 2 friends is ready.').waitFor()
    await button(guest, 'Not ready').click()
    await host.waitForFunction(() => !document.querySelector('.members .avatar.ready'))
    await button(guest, 'Ready').click()
    await button(third, 'Ready').click()
    await host.getByText('Everyone is ready.').waitFor()
    await Promise.all(all.map(page => member(page, 'Kit', /^Ready$/)))

    // Another map asks again, and what is here already stays known.
    await openGame(host, 'Signal')
    await button(host, 'Play Double next').click()
    await member(host, 'River', 'Not downloaded')
    assert.equal(await ring(host, 'River') + await ring(host, 'Kit'), 0)

    // A press that began on one round does not count for the next.
    const press = button(guest, 'Ready')
    await press.hover()
    const pressed = await press.elementHandle()
    await guest.mouse.down()
    await openGame(host, 'Signal')
    await button(host, 'Play Relay next').click()
    await guest.locator('.stage h2', { hasText: 'Relay' }).waitFor()
    await guest.mouse.up()
    assert.equal(await pressed!.evaluate(node => node.isConnected), false, 'that button belonged to the old round')
    await guest.waitForTimeout(300)
    assert.equal(await ring(guest, 'River'), 0)
    await toPage(host, 'party')
    await button(host, 'Skip Relay').click()
    await guest.locator('.stage h2', { hasText: 'Double' }).waitFor()

    // Nobody has to be ready. After the round every device has the files.
    await button(host, 'Launch').click()
    await Promise.all(all.map(playing))
    for (let taps = 0; taps < 2; taps++) await game(guest).getByText('Tap').click()
    await button(host, /^(Launch|Rematch)$/).waitFor()
    for (const name of ['River', 'Kit']) await host.waitForFunction(name => {
      const row = [...document.querySelectorAll('.members li')].find(row => row.textContent!.includes(name))
      return / ms$/.test(row?.querySelector('.state')?.textContent ?? '')
    }, name)
    assert.equal(await ring(host, 'River'), 0)

    // Files that go in another window are gone here too, also away from the party.
    await button(guest, 'History').click()
    const other = await guest.context().newPage()
    await other.goto(new URL('/', guest.url()).href)
    const clear = async () => {
      await toDownloads(other)
      await button(other, 'Clear game files').click()
      await button(other, 'Clear all?').click()
      await member(host, 'River', 'Not downloaded')
    }
    await clear()
    await toPage(guest, 'party')

    // Whoever is ready again after the host picked another map gets that one, and not only the game.
    let open!: () => void
    let held = new Promise<void>(done => { open = done })
    await guest.context().route('**/files/**', async route => { await held; await route.continue().catch(() => {}) })
    await button(guest, 'Ready').click()
    await member(host, 'River', /^Ready, downloading/)
    await chooseMap(host, 'Double')
    await member(host, 'River', 'Not downloaded')
    await button(guest, 'Ready').click()
    await member(host, 'River', /^Ready, downloading/)
    open()
    await member(host, 'River', /^Ready$/)

    // A download from the library goes first, and what the party plays follows by itself.
    await clear()
    await button(guest, 'Not ready').click()
    held = new Promise<void>(done => { open = done })
    await toDownloads(guest)
    await button(guest, 'Download Orbit').click()
    await button(guest, 'Cancel the Orbit download').waitFor()
    await toPage(guest, 'party')
    await button(guest, 'Ready').click()
    await member(host, 'River', 'Ready, not downloaded')
    open()
    await member(host, 'River', /^Ready$/)

    // With every map on its way, the party hears about its own one only.
    await clear()
    let list!: () => void
    const listed = new Promise<void>(done => { list = done })
    await guest.context().route('**/double/package.json', async route => { await listed; await route.continue().catch(() => {}) })
    await openGame(guest, 'Signal')
    await button(guest, /^Download all/).click()
    await guest.locator('.ahead .value').getByText('50%', { exact: true }).waitFor()
    await guest.waitForTimeout(1500) // The host passes on percentages once a second.
    assert.equal(await host.locator('.members li', { hasText: 'River' }).locator('.state').textContent(), 'Ready, not downloaded')
    list()
    await member(host, 'River', /^Ready$/)
    await toPage(guest, 'party')

    // Another mode asks again too. A key that was down on Not ready does not become a yes.
    const modes = await serve(4, 'modes')
    try {
      const lead = await modes.create('Morgan', 'Dash'), friend = await invite(lead, 'River')
      await button(friend, 'Ready').click()
      await member(lead, 'River', /^Ready/)
      await button(friend, 'Not ready').focus()
      await friend.keyboard.down('Space')
      await lead.locator('#party-mode').selectOption('pairs')
      await button(friend, 'Ready').waitFor()
      assert.equal(await button(friend, 'Ready').evaluate(node => node === document.activeElement), true, 'the keyboard stays there')
      await friend.keyboard.down('Space') // A held key repeats, now on the other button.
      await friend.keyboard.up('Space')
      await friend.waitForTimeout(300)
      assert.equal(await ring(friend, 'River'), 0)
      await friend.keyboard.press('Space')
      await member(lead, 'River', /^Ready/)
    } finally {
      await modes.close()
    }

    // Who sits out is not ready anywhere.
    for (const page of [host, guest]) await page.getByRole('radio', { name: 'Players' }).check()
    await button(guest, 'Sit out').click()
    await host.locator('.apart', { hasText: 'River' }).waitFor()
    assert.equal(await host.locator('.avatar.ready').count(), 0)

    // Back in the round through the host, they say so again. The files are still here.
    const files: string[] = []
    guest.on('request', request => { if (new URL(request.url()).pathname.startsWith('/files/')) files.push(request.url()) })
    await host.getByLabel('Move River', { exact: true }).selectOption({ index: 0 })
    await button(guest, 'Ready').waitFor()
    await host.locator('.apart').waitFor({ state: 'detached' })
    await guest.waitForTimeout(300)
    for (const page of all) assert.equal(await page.locator('.avatar.ready').count(), 0, 'nobody is ready for somebody else')
    await button(guest, 'Ready').click()
    await Promise.all(all.map(page => member(page, 'River', /^Ready$/)))
    assert.deepEqual(files, [])

    // The second half of a double click is about the same wish, and not about the button that came in its place.
    const { x, y, width, height } = (await button(guest, 'Not ready').boundingBox())!
    await button(guest, 'Not ready').click()
    await button(guest, 'Ready').waitFor()
    await host.locator('.members li', { hasText: 'River' }).locator('.avatar.ready').waitFor({ state: 'detached' })
    for (const clickCount of [1, 2]) {
      await guest.mouse.move(x + width / 2, y + height / 2)
      await guest.mouse.down({ clickCount })
      await guest.mouse.up({ clickCount })
      // Even if the first reply is slow, the second click must reach the replacement button.
      if (clickCount === 1) await button(guest, 'Not ready').waitFor()
    }
    await member(host, 'River', /^Ready$/)
    await guest.waitForTimeout(350)
    assert.equal(await button(guest, 'Not ready').count(), 1, 'a double click is one yes')
    assert.equal(await ring(host, 'River'), 1, 'the host still sees the guest ready')

    // Who becomes the host launches instead, and a key meant for Ready must not do that.
    await button(guest, 'Not ready').focus()
    await button(host, 'Leave').click()
    await button(host, 'Leave the party?').click()
    await guest.locator('#launch').waitFor()
    assert.equal(await guest.evaluate(() => document.activeElement?.id), 'launch-status')
  },

  /** The next game comes along behind a round, slowly, and at full speed once nobody plays. */
  async behind({ create }) {
    const host = await create('Morgan'), guest = await invite(host, 'River')
    const paced: string[] = [], plain: string[] = []
    let finished = 0, heard = 0
    guest.on('requestfinished', request => { if (request.headers()['gamelobby-preload'] && request.url().includes('/files/')) { finished++; heard = performance.now() } })
    async function until(there: () => boolean, what: string) {
      for (const end = performance.now() + 8000; !there(); await guest.waitForTimeout(50)) assert.ok(performance.now() < end, what)
    }
    let letGo!: () => void
    let gate = new Promise<void>(done => { letGo = done })
    const files = async (route: Route) => {
      const rate = route.request().headers()['gamelobby-preload']
      ;(rate ? paced : plain).push(rate ?? route.request().url())
      if (rate) await gate
      await route.continue().catch(() => {})
    }
    await guest.route('**/files/**', files)
    // The host wants nothing behind a round.
    await toDownloads(host)
    await host.getByLabel('Download the next map during a round').selectOption('Off')
    const quiet: string[] = []
    host.on('request', request => { if (request.headers()['gamelobby-preload']) quiet.push(request.url()) })
    await openGame(host, 'Signal')
    await button(host, 'Add Double to the queue').click()
    await toPage(host, 'party')
    await button(host, 'Launch').click()
    await Promise.all([host, guest].map(playing))
    await until(() => paced.length > 0, 'the next map downloads while the round runs')
    assert.deepEqual([...new Set(paced)], ['256'])
    await button(guest, 'Preferences').click()
    const speed = guest.getByLabel('Download the next map during a round')
    assert.equal(await speed.inputValue(), '256')
    await guest.locator('#ahead-about', { hasText: /Downloading Double · \d+%/ }).waitFor()
    await speed.selectOption('128')
    await until(() => paced.includes('128'), 'the player can reduce the rate without leaving the round')
    await button(guest, 'Preferences').click()
    const before = plain.length
    for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
    await guest.locator('.stage h2', { hasText: 'Double' }).waitFor()
    // The paced request never got an answer, so what comes now comes at full speed.
    await until(() => plain.length > before, 'the lobby brings it')
    await host.locator('.members li', { hasText: 'River' }).locator('.state', { hasText: / ms$/ }).waitFor()
    await host.locator('.members li', { hasText: 'Morgan' }).locator('.state', { hasText: 'Not downloaded' }).waitFor()
    assert.deepEqual(quiet, [])

    // Without a hurry it is here before the round ends, and the next launch asks for nothing.
    letGo()
    gate = Promise.resolve()
    finished = 0
    await toDownloads(guest)
    await button(guest, 'Clear game files').click()
    await button(guest, 'Clear all?').click()
    await openGame(guest, 'Signal')
    await button(guest, 'Add Relay to the queue').click()
    await button(host, 'Launch').click()
    await Promise.all([host, guest].map(playing))
    const last = plain.length
    await until(() => finished > 0 && performance.now() - heard > 1000, 'the next one came whole')
    await button(guest, 'Preferences').click()
    await guest.locator('#ahead-about', { hasText: 'Relay is ready.' }).waitFor()
    await button(guest, 'Preferences').click()
    for (let taps = 0; taps < 2; taps++) await game(guest).getByText('Tap').click()
    await guest.locator('.stage h2', { hasText: 'Relay' }).waitFor()
    await host.locator('.members li', { hasText: 'River' }).locator('.state', { hasText: / ms$/ }).waitFor()
    await button(host, 'Launch').click()
    await Promise.all([host, guest].map(playing))
    assert.equal(plain.length, last, 'the launch has every file already')
  },

  /** Somebody who sits out gets no files that they did not ask for. */
  async aside() {
    const { create, close } = await serve(3, 'shown')
    try {
      const host = await create('Morgan', 'Show'), guest = await invite(host, 'River'), third = await invite(host, 'Kit')
      const download = third.locator('.stage .ahead').getByRole('button', { name: /^Download/ })
      const asked: Record<'River' | 'Kit', string[]> = { River: [], Kit: [] }
      let held = true
      for (const [page, name] of [[guest, 'River'], [third, 'Kit']] as const) await page.route('**/files/**', async route => {
        const behind = !!route.request().headers()['gamelobby-preload']
        asked[name].push(behind ? 'behind' : 'full')
        // The next game never arrives, so its download goes on until somebody ends it.
        if (!behind && !held) await route.continue().catch(() => {})
      })
      async function getsNext(name: 'River' | 'Kit') {
        for (const end = performance.now() + 8000; !asked[name].includes('behind'); await third.waitForTimeout(50)) assert.ok(performance.now() < end, `${name} gets the next game`)
      }

      // Ready brings the files, and sitting out ends that.
      await button(third, 'Ready').click()
      await third.locator('.stage .ahead').getByRole('button', { name: 'Cancel' }).waitFor()
      await button(third, 'Sit out').click()
      await download.waitFor()
      held = false
      asked.Kit = []
      await openGame(host, 'Signal')
      await button(host, 'Add Relay to the queue').click()
      await toPage(host, 'party')
      await button(host, 'Launch').click()
      await Promise.all([host, guest].map(playing))
      await getsNext('River')
      await third.waitForTimeout(1500)
      assert.deepEqual(asked.Kit, [])

      // Whoever watches goes along once their own view runs, until they stop.
      const view = new Promise<Route>(done => void third.route(route => route.pathname.startsWith('/play/'), done, { times: 1 }))
      await button(third, 'Watch').click()
      const late = await view
      await third.waitForTimeout(1500)
      assert.deepEqual(asked.Kit, [], 'the game they watch goes first')
      await late.continue()
      await getsNext('Kit')
      const ends = () => third.waitForEvent('requestfailed', request => !!request.headers()['gamelobby-preload'])
      // A view that stopped working gets nothing either, until it runs again.
      await Promise.all([ends(), game(third).locator('#graphics').click()])
      asked.Kit = []
      await third.waitForTimeout(1000)
      await button(third, 'Stop watching').click()
      await button(third, 'Watch').click()
      await third.waitForTimeout(500)
      assert.deepEqual(asked.Kit, [])
      await third.locator('.loading').getByRole('button', { name: 'Watch' }).click()
      await getsNext('Kit')
      await Promise.all([ends(), button(third, 'Stop watching').click()])
      await heading(third, /'s party$/).waitFor()
      asked.Kit = []
      for (let taps = 0; taps < 3; taps++) await game(guest).getByText('Tap').click()
      await third.locator('.stage .tag', { hasText: 'Signal' }).waitFor()
      await third.waitForTimeout(1000)
      assert.deepEqual(asked.Kit, [], 'also not after the round')
      await download.click()
      await third.locator('.stage .ahead button').waitFor({ state: 'detached' })
    } finally { await close() }
  },

  /** The first guest lookup must not decide readiness for the next game on a map with the same ID. */
  async modeInventory() {
    const { open, close } = await serve(4, 'modes')
    const links: ReturnType<typeof watchInventory>[] = []
    let resume!: () => void, alarm: NodeJS.Timeout | undefined, expired = false
    const gate = new Promise<void>(done => { resume = done })
    try {
      const catalog = JSON.parse(await readFile(join(out, 'modes/catalog.json'), 'utf8'))
      const host = await open('Morgan')
      const owner = watchInventory(host, catalog)
      links.push(owner)
      await createParty(host, 'Dash')
      await host.locator('#party-mode').selectOption('pairs')
      await host.locator('.stage .facts').getByText('Team taps', { exact: true }).waitFor()
      const guest = await open('River', await host.getByLabel('Invite link').inputValue())
      const friend = watchInventory(guest, catalog)
      links.push(friend)
      const pages = [host, guest]
      for (const page of pages) await page.setViewportSize({ width: 992, height: 640 })

      // Only a supervised run races the five-second inventory timeout.
      console.log('Guest inventory', lateInventory ? 'late Dash reply' : 'completed lobby read')
      if (lateInventory) await guest.route(friend.dash, async route => {
        alarm = setTimeout(() => { expired = true; resume() }, 3000)
        await gate
        await route.continue()
      }, { times: 1 })
      const [first] = await Promise.all([guest.waitForRequest(friend.dash), button(guest, 'Join party').click()])
      const download = guest.locator('.stage .ahead button')
      if (!lateInventory) {
        await within(friend.completed(first, 'Dash', 'lobby'), 'Dash inventory')
        await download.waitFor()
      }
      await host.locator('.members .name', { hasText: 'River' }).waitFor()
      const [second] = await Promise.all([guest.waitForRequest(friend.loop), chooseMap(host, 'Relay', 1)])
      await within(friend.completed(second, 'Loop', 'lobby'), 'Loop inventory')
      for (const page of pages) {
        await page.locator('.stage .tag', { hasText: /^Loop$/ }).waitFor({ state: 'attached' })
        await page.locator('.stage .facts').getByText('Team taps', { exact: true }).waitFor()
      }
      await download.waitFor()
      for (const link of links) link.selected()
      assert.equal(owner.files.length + friend.files.length, 0)
      await button(host, 'Launch').click()
      await Promise.all(pages.map(playing))
      clearTimeout(alarm)
      resume()
      assert.ok(!expired, 'guest list released before play, late reply unproven')
      if (lateInventory) await within(friend.completed(first, 'Dash', 'playing'), 'Late Dash inventory')

      for (const page of pages) {
        assert.deepEqual(await game(page).locator('body').evaluate(({ dataset }) =>
          [dataset.game, dataset.map, dataset.mode, dataset.rules]), ['loop', 'relay', 'pairs', '{"goal":2}'])
        await teamBar(page, [0, 0])
      }
      const { team } = friend.playing()
      assert.ok(team === 'red' || team === 'blue')
      assert.equal(owner.playing().team, team === 'red' ? 'blue' : 'red')
      const tap = game(guest).getByText('Tap')
      await tap.click()
      const points = team === 'red' ? [1, 0] : [0, 1]
      for (const page of pages) await teamBar(page, points)
      for (const link of links) {
        const { scores } = link.playing()
        assert.deepEqual([scores.red ?? 0, scores.blue ?? 0], points)
      }

      // Both lists feed the download button. It is also absent while the lookup is pending.
      const returns = pages.flatMap(page => ['/cores.json', friend.loop].map(async path => {
        const response = await page.waitForResponse(new URL(path, page.url()).href)
        assert.ok(response.ok())
        assert.equal(await within(response.finished(), 'Returned inventory'), null)
      }))
      await Promise.all([...returns, tap.click()])
      for (const page of pages) {
        await heading(page, team === 'red' ? 'Red wins' : 'Blue wins').waitFor()
        await page.locator('.board header').getByText('Relay, Team taps', { exact: true }).waitFor()
        await page.locator('.stage .tag', { hasText: /^Loop$/ }).waitFor({ state: 'attached' })
        await page.locator('iframe').waitFor({ state: 'detached' })
        assert.equal(await page.locator('.launch .missing').textContent(), '')
        await within(page.evaluate(() => new Promise<void>(done =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())))), 'Returned inventory paint')
        assert.equal(await page.locator('.stage .ahead button').count(), 0, 'Loop is still downloaded')
      }
      for (const link of links) {
        link.selected()
        await link.verify()
      }
    } catch (error) {
      for (const link of links) console.error('List timing', [...link.lists.values()])
      throw error
    } finally {
      clearTimeout(alarm)
      resume()
      await close()
    }
  },

  /** What the host asks for goes along to other maps and games, and everyone sees what is played and with whom. */
  async modes() {
    const { create, close } = await serve(4, 'modes')
    try {
      const host = await create('Morgan', 'Dash'), guest = await invite(host, 'River'), third = await invite(host, 'Kit')
      const both = [host, guest], everyone = [host, guest, third]
      // After scrolling, Safari lays its scroll bar over the edge of the page for a while, and then finds the page itself in front of what is whole there.
      if (engine === 'webkit') for (const page of everyone) await page.addStyleTag({ content: '.scroll { scrollbar-width: none }' })
      const asked = everyone.map(page => {
        const files: string[] = []
        page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/files/')) files.push(request.url()) })
        return files
      })
      const facts = (page: Page, ...items: string[]) => page.waitForFunction(items =>
        [...document.querySelectorAll('.stage .facts span')].map(node => node.textContent).join('|').startsWith(items.join('|')), items)
      const travels = (page: Page) => page.getByRole('region', { name: 'Every game', exact: true })
      const mode = host.getByLabel('Mode', { exact: true }), teams = host.getByLabel('Teams', { exact: true })
      const team = (page: Page, side: string) => page.locator('.sides > div', { has: page.locator('h3 span').getByText(side, { exact: true }) })

      for (const page of both) {
        await facts(page, 'Tap race', 'Individual')
        await travels(page).getByText('The default on Relay is Tap race.', { exact: true }).waitFor()
      }
      await travels(guest).getByText('Map default', { exact: true }).waitFor()
      assert.equal(await travels(guest).getByRole('combobox').count(), 0, 'a guest reads what the host chose')

      // The way to the mode starts at the map, also from the other tab, without a mouse and in a narrow window.
      assert.equal(await button(guest, 'Change mode').count(), 0)
      await host.setViewportSize({ width: 390, height: 844 })
      await host.getByRole('radio', { name: 'You' }).check()
      await button(host, 'Change mode').press('Enter')
      await host.locator('#party-mode:focus').waitFor()
      assert.ok(await inView(mode), 'the mode is in view')
      await host.setViewportSize({ width: 1280, height: 800 })

      // An edit for the other rules that is still on its way does not show among the new ones.
      const target = host.getByRole('spinbutton', { name: 'Target' })
      await target.fill('5')
      await target.press('Enter')
      await mode.selectOption({ label: 'Team taps' })
      for (const page of everyone) await facts(page, 'Team taps', 'Two teams')
      assert.equal(await target.inputValue(), '2')
      // Neither does a number that was still being typed when they changed. The change comes from elsewhere, so the field keeps the focus.
      await mode.evaluate((node: HTMLSelectElement) => {
        const field = document.querySelector<HTMLInputElement>('#map-goal')!
        field.focus()
        field.value = '7'
        field.dispatchEvent(new InputEvent('input', { bubbles: true }))
        node.value = ''
        node.dispatchEvent(new Event('change', { bubbles: true }))
      })
      for (const page of everyone) await facts(page, 'Tap race', 'Individual')
      assert.equal(await target.inputValue(), '3')
      await mode.selectOption({ label: 'Team taps' })
      for (const page of everyone) await facts(page, 'Team taps', 'Two teams')
      assert.equal(await target.inputValue(), '2')
      await guest.locator('.setting', { hasText: 'Target' }).getByText('2', { exact: true }).waitFor()
      await travels(guest).getByText('Team taps', { exact: true }).waitFor()

      // Two friends on one side stay there in another game, also after a map without that mode.
      await teams.selectOption({ label: 'Keep the same' })
      const side = await team(guest, 'Sun').getByText('River').count() ? 'Sun' : 'Moon', other = side === 'Sun' ? 'Moon' : 'Sun'
      if (await team(host, side).getByText('Morgan').count()) await button(guest, `Join ${other}`).click()
      const [own, across] = await team(host, 'Sun').getByText('Morgan').count() ? ['Sun', 'Moon'] as const : ['Moon', 'Sun'] as const
      await team(host, across).getByText('River').waitFor()
      if (await team(third, own).getByText('Kit').count()) await button(third, `Join ${across}`).click()
      await team(host, across).getByText('Kit').waitFor()

      // The list of maps already tells what each of them would play.
      await button(host, 'Change game or map').click()
      const list = host.getByRole('dialog')
      assert.deepEqual(await list.locator('.choice').evaluateAll(rows => rows.map(row => row.querySelector('span')!.textContent)), ['Team taps', 'Pairs', 'Team taps'])
      await list.locator('.choice', { hasText: 'Double' }).click()
      await list.getByText('No Team taps on Double. It plays its default.', { exact: true }).waitFor()
      // Whoever is down at their own settings in a small window sees it too.
      const instead = (page: Page) => page.locator('.launch').getByText('No Team taps on Double. It plays its default.', { exact: true })
      const you = guest.getByRole('radio', { name: 'You' })
      await you.check()
      await button(host, 'Use this map').click()
      for (const page of everyone) await instead(page).waitFor()
      for (const size of [{ width: 390, height: 844 }, { width: 640, height: 400 }]) {
        await guest.setViewportSize(size)
        await guest.locator('.setup').evaluate(node => node.scrollIntoView())
        assert.ok(await inView(instead(guest)), `a guest sees which mode is missing at ${size.width} x ${size.height}`)
      }
      assert.ok(await you.isChecked())
      assert.equal(await mode.locator(':checked').textContent(), 'Team taps', 'the wish stays')
      // So does a host who asks for it from down there.
      await host.setViewportSize({ width: 390, height: 844 })
      await mode.selectOption({ label: 'Map default' })
      for (const page of everyone) await instead(page).waitFor({ state: 'detached' })
      await button(host, 'Change mode').click()
      await host.locator('#party-mode:focus').waitFor()
      await mode.selectOption({ label: 'Team taps' })
      await instead(host).waitFor()
      assert.ok(await inView(mode) && await inView(instead(host)), 'the choice and what comes of it are in view together')
      await host.setViewportSize({ width: 1280, height: 800 })

      // A number that was still being typed for one game does not reach a setting of the same name in the next.
      const pace = host.getByRole('spinbutton', { name: 'Pace' })
      await pace.evaluate((field: HTMLInputElement) => {
        field.value = '7'
        field.dispatchEvent(new InputEvent('input', { bubbles: true }))
      })
      await chooseMap(host, 'Relay', 1)
      await facts(host, 'Team taps', 'Two teams')
      assert.equal(await pace.inputValue(), '1')
      // A small window shows the mode and all three buttons in full, with room for a scroll bar, which a test browser hides.
      const change = button(host, 'Change game or map'), choose = button(host, 'Change mode'), ahead = button(host, /^Download now · .+ MB$/)
      await ahead.waitFor()
      assert.equal(await ahead.getAttribute('aria-label'), await ahead.textContent(), 'it is called what it says')
      const bars = await Promise.all(both.map(page => page.addStyleTag({ content: '.scroll { padding-right: 15px }' })))
      for (const size of [{ width: 640, height: 400 }, { width: 861, height: 700 }, { width: 861, height: 400 }]) {
        for (const page of both) {
          await page.setViewportSize(size)
          await facts(page, 'Team taps', 'Two teams')
          await page.locator('.stage').evaluate(node => node.scrollIntoView())
          const named = page.locator('.stage .facts span').first()
          assert.ok(await inView(named) && await fits(named), `the mode is whole at ${size.width} x ${size.height}`)
        }
        for (const action of [change, choose, ahead]) {
          assert.ok(await inView(action) && await fits(action), `${await action.textContent()} is whole at ${size.width} x ${size.height}`)
        }
      }
      // Each of them works in the narrowest.
      await change.click()
      await list.waitFor()
      await host.keyboard.press('Escape')
      await list.waitFor({ state: 'detached' })
      await choose.click()
      await host.locator('#party-mode:focus').waitFor()
      await ahead.click()
      await host.locator('.ahead').waitFor({ state: 'detached' })
      for (const bar of bars) await bar.evaluate((node: Element) => node.remove())
      for (const page of both) await page.setViewportSize({ width: 1280, height: 800 })
      const [near, far] = own === 'Sun' ? ['Red', 'Blue'] : ['Blue', 'Red']
      for (const page of everyone) {
        await facts(page, 'Team taps', 'Two teams')
        await team(page, near!).getByText('Morgan').waitFor()
        for (const name of ['River', 'Kit']) await team(page, far!).getByText(name).waitFor()
      }

      // On a phone the teams come right after the mode, also with the keyboard. The choice, what comes of it and what a friend reads all show whole.
      const phones = [host, third]
      for (const page of phones) await page.setViewportSize({ width: 390, height: 844 })
      await mode.press(tabKey)
      await host.locator('#party-teams:focus').waitFor()
      // Safari scrolls only after the key.
      if (engine === 'webkit') await host.waitForTimeout(100)
      assert.ok(await inView(teams), 'the teams are in view at 390 x 844')
      const spare = await teams.evaluate((node: HTMLSelectElement) => {
        // As wide as its longest answer needs.
        const free = node.cloneNode(true) as HTMLSelectElement
        free.style.cssText = 'position: absolute; width: max-content; max-width: none'
        node.after(free)
        const spare = node.offsetWidth - free.offsetWidth
        free.remove()
        return spare
      })
      assert.ok(spare >= 0, `every answer about teams shows whole at 390 x 844, ${spare} px to spare`)
      // Teams that are drawn at launch have no sides before it, and everyone hears why.
      await teams.selectOption({ label: 'Shuffle each match' })
      const drawn = host.getByText('Ready to launch. Teams are shuffled at launch.', { exact: true })
      await drawn.waitFor()
      assert.ok(await inView(teams) && await inView(drawn) && await fits(drawn), 'the teams and what comes of them are in view together at 390 x 844')
      const answer = travels(third).getByText('Shuffle each match', { exact: true })
      await answer.waitFor()
      await answer.evaluate(node => node.scrollIntoView({ block: 'nearest' }))
      assert.ok(await inView(answer) && await fits(answer), 'a friend reads how teams are made at 390 x 844')
      for (const page of phones) await page.setViewportSize({ width: 1280, height: 800 })
      for (const page of [guest, third]) await page.getByText('Waiting for Morgan to launch. Teams are shuffled at launch.', { exact: true }).waitFor()
      await guest.setViewportSize({ width: 375, height: 812 })
      await askToLeave(guest)
      await guest.keyboard.press('Escape')
      await button(guest, 'Leave').waitFor()
      await guest.setViewportSize({ width: 1280, height: 800 })
      for (const page of everyone) assert.equal(await page.locator('.sides h3').count(), 0)
      await button(host, 'Launch').click()
      await Promise.all(everyone.map(playing))
      const received = () => Promise.all(everyone.map(page => game(page).locator('body').evaluate(({ dataset }) => [dataset.mode, dataset.rules])))
      assert.deepEqual(await received(), everyone.map(() => ['pairs', '{"goal":2}']))
      const tap = game(guest).getByText('Tap')
      await tap.click()
      await game(guest).locator('body[data-score="1"]').waitFor()
      await tap.click()
      await heading(host, /^(Red|Blue) wins$/).waitFor()
      await host.locator('.board header').getByText('Relay, Team taps', { exact: true }).waitFor()
      const sizes = await host.locator('.scores tbody').evaluateAll(sides => sides.map(side => side.querySelectorAll('tr:not(.team)').length).sort())
      assert.deepEqual(sizes, [1, 2])
      await button(guest, 'History').click()
      await guest.locator('.rounds li').getByText('Team taps, Loop', { exact: true }).waitFor()
      await toPage(guest, 'party')

      await button(host, 'Rematch').waitFor()
      // The other way to play is in the same files, so neither the change nor the launch fetches any.
      const cold = asked.map(files => files.length)
      assert.ok(cold.every(count => count > 0), `everyone fetched the game: ${cold}`)
      await travels(host).getByRole('button', { name: 'Restore defaults' }).click()
      for (const page of everyone) await facts(page, 'Tap race', 'Individual')
      // Each of them has an answer of its own.
      await travels(third).getByText('Map default', { exact: true }).waitFor()
      await travels(third).getByText('Reset on each map', { exact: true }).waitFor()
      await host.waitForFunction(() => ['mode', 'teams'].map(id => document.querySelector<HTMLSelectElement>('#party-' + id)!.value).join() === ',default')
      await button(host, 'Launch').click()
      await Promise.all(everyone.map(playing))
      assert.deepEqual(await received(), everyone.map(() => [undefined, '{"goal":3}']), 'the rules of the default are back')
      assert.deepEqual(asked.map(files => files.length), cold, 'nothing is fetched again')
    } finally {
      await close()
    }
  },

  /** After maps where everyone plays alone, friends are back on the sides they chose, and the page names the mode that is really played. */
  async returns() {
    const { create, close } = await serve(4, 'modes')
    try {
      const host = await create('Morgan', 'Dash'), guest = await invite(host, 'River'), both = [host, guest]
      const mode = host.locator('#party-mode'), teams = host.locator('#party-teams'), dialog = host.getByRole('dialog')
      /** Everyone sees the same mode and the same sides. Without sides everyone plays alone. */
      const shows = (game: string, played: string, sides = '') => Promise.all(both.map(page => page.waitForFunction(wanted => [
        document.querySelector('.stage .tag')?.textContent,
        [...document.querySelectorAll('.stage .facts span')].slice(0, 2).map(part => part.textContent).join(', '),
        [...document.querySelectorAll('.sides > div')].map(side => [...side.querySelectorAll('h3 span, .name')].map(part => part.textContent).join(' ')).join(', ')
      ].join(': ') === wanted, [game, played, sides].join(': ')).catch(cause => { throw new Error(`Not everyone sees ${[game, played, sides].join(': ')}`, { cause }) })))
      /** What the host chose, as the host and a friend read it, and what the list of maps says each of them plays. */
      async function chosen(label: string, rows: string[]) {
        assert.equal(await mode.locator(':checked').textContent(), label)
        await guest.getByRole('region', { name: 'Every game', exact: true }).getByText(label, { exact: true }).waitFor()
        await button(host, 'Change game or map').click()
        await dialog.waitFor()
        assert.deepEqual(await dialog.locator('.choice').evaluateAll(rows => rows.map(row => row.querySelector('span')!.textContent)), rows)
        assert.equal(await dialog.locator('.detail .facts span').first().textContent(), rows[0], 'the details agree with the list')
        await host.keyboard.press('Escape')
        await mapsGone(host, `Escape with ${label}`)
      }

      await shows('Dash', 'Tap race, Individual')
      await mode.selectOption({ label: 'Team taps' })
      await shows('Dash', 'Team taps, Two teams', 'Sun Morgan, Moon River')
      await teams.selectOption({ label: 'Keep the same' })
      await button(guest, 'Join Sun').click()
      await shows('Dash', 'Team taps, Two teams', 'Sun Morgan River, Moon')
      await chosen('Team taps', ['Team taps', 'Pairs', 'Team taps'])

      // Back to what each map plays by itself. On this one everyone plays alone.
      await mode.selectOption({ label: 'Map default' })
      await shows('Dash', 'Tap race, Individual')
      await chosen('Map default', ['Tap race', 'Pairs', 'Tap race'])
      for (const page of both) await page.getByText('The default on Relay is Tap race.', { exact: true }).waitFor()

      // Through another game where everyone plays alone, and then on sides with other names.
      await chooseMap(host, 'Relay', 1)
      await shows('Loop', 'Tap race, Individual')
      await mode.selectOption({ label: 'Team taps' })
      await shows('Loop', 'Team taps, Two teams', 'Red Morgan River, Blue')
      await chooseMap(host, 'Relay')
      await shows('Dash', 'Team taps, Two teams', 'Sun Morgan River, Moon')

      // A party that does not keep its sides gets even ones again.
      await teams.selectOption({ label: 'Reset on each map' })
      await mode.selectOption({ label: 'Map default' })
      await shows('Dash', 'Tap race, Individual')
      await mode.selectOption({ label: 'Team taps' })
      await shows('Dash', 'Team taps, Two teams', 'Sun Morgan, Moon River')
    } finally {
      await close()
    }
  },

  /** In a very low window a page and its launch bar scroll as one. Every page still starts at its top, with all tabs within reach. */
  async low() {
    const { create, close } = await serve(4, 'modes')
    try {
      const host = await create('Morgan', 'Dash'), guest = await invite(host, 'River')
      // After scrolling, Safari lays its scroll bar over the edge of the page for a while, and then finds the page itself in front of what is whole there. The bar takes no room, so nothing else changes without it.
      if (engine === 'webkit') await host.addStyleTag({ content: '.content { scrollbar-width: none }' })
      /** How far the window, the content and the page are scrolled, across and down. */
      const moved = () => host.evaluate(() => [document.documentElement, ...document.querySelectorAll('.content, .scroll')].flatMap(node => [node.scrollLeft, node.scrollTop]))
      const still = [0, 0, 0, 0, 0, 0]
      const { reach, back } = keyboard(host)
      /**
       * Where the title of this page is, or else whatever has the keyboard, what is in front of its four sides, and how far everything is scrolled. A failure says it.
       * Safari scrolls to what has the keyboard only after the key, so it gets half a second to come to rest, and tells each change on the way with its time. What is wrong then still fails below. Other browsers have to be right at once.
       */
      async function rest(title = ''): Promise<string> {
        const quiet = engine !== 'webkit' ? 0 : title ? 500 : 60
        const changes = await host.evaluate(async ([title, quiet]) => {
          const changes: { ms: number; seen: string }[] = [], begin = performance.now()
          let now = begin, since = begin
          do {
            const node = (title && document.querySelector(title)) || document.activeElement || document.body
            const { left, top, right, bottom } = node.getBoundingClientRect(), x = (left + right) / 2, y = (top + bottom) / 2
            const seen = JSON.stringify({
              node: node.id || node.textContent?.slice(0, 30) || node.tagName,
              box: [left, top, right, bottom].map(side => Math.round(side * 10) / 10),
              front: [[x, top + 1], [x, bottom - 1], [left + 1, y], [right - 1, y]].map(([x, y]) => {
                const at = document.elementFromPoint(x!, y!)
                return !at ? 'nothing' : node.contains(at) ? 'itself' : `${at.tagName} ${at.getAttribute('class')}`
              }),
              scrolled: [document.documentElement, ...document.querySelectorAll('.content, .scroll')].map(part => [part.scrollLeft, part.scrollTop, part.clientWidth, part.clientHeight, part.scrollHeight])
            })
            if (seen !== changes.at(-1)?.seen) {
              since = now
              changes.push({ ms: Math.round(now - begin), seen })
            }
            if (!quiet) break
            await new Promise(requestAnimationFrame)
            now = performance.now()
          } while (now - since < quiet && now - begin < 1000)
          return changes
        }, [title, quiet] as const)
        const story = changes.map(({ ms, seen }) => `${ms} ms ${seen}`).join(', then ')
        assert.ok(changes.at(-1)!.ms <= 500, `it comes to rest within half a second, ${story}`)
        if (title && changes.length > 1) console.log(`NOTE  low, ${title} moved by itself: ${story}`)
        return story
      }
      /** Everything Tab stops at, in the order of the page. What names itself by an id is a setting, or Launch. */
      const stops = ['Games', 'Party2', 'History', 'Settings', 'Change game or map', 'Change mode', 'Remove Relay from the queue', 'Download now', 'Sit out', 'Move River', 'Add a game', 'Remove River', 'Invite link', 'Copy link',
        'Match', 'party-mode', 'party-teams', 'map-goal', 'game-practice', 'game-pace', 'Invite', 'Leave', 'launch']
      const forward = tabKey, backward = tabKey.replace('Tab', 'Shift+Tab')
      /** One press further. Whatever has the keyboard then is in view, and is named. The body has no name. */
      async function step(key: string, width: number, again = false): Promise<string> {
        await host.keyboard.press(key)
        const story = await rest()
        const at = await host.evaluate(() => {
          const node = document.activeElement
          if (!node || node === document.body) return { name: '', scrolls: false, text: false, sides: true, cut: 0 }
          const box = node.getBoundingClientRect(), frame = node.closest('.rail, .content') ?? document.body
          // Without its border and scroll bar. The line around the focus takes 4 px more on both sides.
          const left = frame.getBoundingClientRect().left + frame.clientLeft, top = frame.getBoundingClientRect().top + frame.clientTop
          return {
            name: (node.getAttribute('aria-label') || node.id || (node.closest('label') ?? node).textContent || node.tagName).replace(/ · .*/, ''),
            scrolls: node === frame, text: node.matches('input.field'),
            sides: box.width > 2 && box.height > 2 && box.left - 4 >= left && box.right + 4 <= left + frame.clientWidth,
            cut: Math.max(top - box.top, box.bottom - top - frame.clientHeight)
          }
        })
        // Some browsers also stop at what scrolls.
        if (at.scrolls && !again) return step(key, width, true)
        // On the way back a browser may bring the words of a text field into view without its edge.
        assert.ok(at.sides && at.cut <= (at.text && key === backward ? 8 : 1), `${at.name} is in view after ${key} at ${width} x 240, ${at.cut} px cut off, ${story}`)
        const [windowLeft, windowTop, contentLeft] = await moved()
        assert.deepEqual([windowLeft, windowTop, contentLeft], [0, 0, 0], `only the page moves, and only down, for ${at.name} at ${width} x 240`)
        return at.name
      }
      assert.deepEqual(await host.locator('.rail button:not(.crew) span, .rail b').allTextContents(), ['Games', 'Party', '2', 'History', 'Settings'])
      assert.equal(await host.locator('.rail [aria-current] > span').textContent(), 'Party')
      // The tabs stand below the page at 320 and 520, and beside it at 640 and 861.
      for (const width of [640, 320, 520, 861]) {
        await host.setViewportSize({ width, height: 240 })
        for (const part of await host.locator('.rail button:not(.crew), .rail button:not(.crew) span, .rail b').all()) assert.ok(await inView(part), `the rail shows all of ${await part.textContent()} at ${width} x 240 before anything scrolls`)
        const mark = await host.locator('.rail [aria-current]').evaluate(node => {
          const { width, height } = getComputedStyle(node, '::before')
          return [parseFloat(width), parseFloat(height)]
        })
        assert.ok(mark.every(side => side >= 3), `the tab of this page is marked at ${width} x 240, ${mark}`)
      }
      for (const width of [640, 320, 520, 861]) {
        await host.setViewportSize({ width, height: 240 })
        for (const way of ['click', 'Enter']) for (const [tab, title] of [['settings', 'Settings'], ['history', 'History'], ['games', 'Games'], ['party', 'Your party']] as const) {
          const what = `${title} by ${way} at ${width} x 240`, item = host.locator('.rail .' + tab)
          if (way === 'Enter') {
            // From one tab to the next with the keyboard alone. Some browsers left it at the title after a click, right behind the tabs.
            if (tab === 'settings') await back('Party2')
            await (tab === 'settings' || tab === 'party' ? reach : back)(tab === 'party' ? 'Party2' : title)
            const story = await rest()
            assert.ok(await item.evaluate(node => node === document.activeElement) && await inView(item), `the tab with the keyboard is in view for ${what}, ${story}`)
          }
          // The page before it is scrolled to its end, and has come to rest there. Only the empty history, before Games, is too short for that, and two games leave little to scroll.
          await host.mouse.move(width / 2, 130)
          await host.mouse.wheel(0, 5000)
          await host.waitForFunction(least => {
            const { scrollTop, clientHeight, scrollHeight } = document.querySelector('.content')!
            return scrollTop >= least && scrollTop + clientHeight >= scrollHeight - 1
          }, tab === 'games' ? 0 : 60)
          if (way === 'click') await item.click()
          else await host.keyboard.press('Enter')
          const top = host.locator('h1', { hasText: title })
          await top.waitFor()
          const story = await rest('h1')
          assert.deepEqual(await moved(), still, `${what} starts at its top, ${story}`)
          // A narrow library spends its first line on the tabs, and keeps the title for a screen reader.
          assert.ok(await inView(tab === 'games' ? button(host, 'Home') : top), `${what} shows its title, ${story}`)
        }
        // From the first tab to Launch and back, every stop in its order. Nothing is skipped, holds the keyboard or loses it to the body on the way.
        await host.locator('.stage .ahead button').waitFor()
        assert.equal(await step(backward, width), 'Games', `the keyboard starts at the first tab at ${width} x 240`)
        for (const name of stops.slice(1)) assert.equal(await step(forward, width), name, `${forward} goes on to ${name} at ${width} x 240`)
        assert.ok(await inView(button(host, 'Launch')), `nothing covers Launch at ${width} x 240`)
        for (const name of stops.slice(0, -1).reverse()) assert.equal(await step(backward, width), name, `${backward} goes back to ${name} at ${width} x 240`)
        // Past either end the keyboard may be at the body once, and then comes in at the other end. Firefox keeps it outside the page.
        if (engine !== 'firefox') for (const [key, name] of [[backward, 'launch'], [forward, 'Games']] as const) {
          assert.equal(await step(key, width) || await step(key, width), name, `${key} past the end comes in at ${name} at ${width} x 240`)
        }
        // A shortcut to a control further down moves only the page.
        for (const [name, control] of [['Change mode', host.locator('#party-mode')], ['Invite', host.locator('.invite .copy')]] as const) {
          await reach(name)
          await host.keyboard.press('Enter')
          await control.and(host.locator(':focus')).waitFor()
          const story = await rest()
          assert.ok(await inView(control), `${name} shows its control at ${width} x 240, ${story}`)
          assert.deepEqual((await moved()).slice(0, 2), [0, 0], `${name} leaves the window where it is at ${width} x 240`)
        }
      }

      // So does the party after a round that began at the end of the page.
      await button(host, 'Launch').press('Enter')
      await Promise.all([playing(host), playing(guest)])
      const tap = game(guest).getByText('Tap')
      for (let i = 1; i <= 3; i++) {
        await tap.click()
        if (i < 3) await game(guest).locator(`body[data-score="${i}"]`).waitFor()
      }
      await button(host, 'Rematch').waitFor()
      const start = await rest('.board h2')
      assert.deepEqual(await moved(), still, `a result starts at its top, ${start}`)
      assert.equal(await host.evaluate(() => document.activeElement?.textContent), 'Your party', 'and at its title for the keyboard')

      // A result has its headings, and says what it is of as soon as the card above it no longer does.
      const result = host.getByRole('region', { name: 'Last round', exact: true }), of = result.getByText('Relay, Tap race', { exact: true })
      const mode = host.getByLabel('Mode', { exact: true }), headings = result.getByRole('columnheader')
      async function shows(named: boolean, what: string, full = false) {
        // Back at the top, the way someone gets there.
        await host.locator('.rail .history').click()
        await host.locator('h1', { hasText: 'History' }).waitFor()
        await toPage(host, 'party')
        await result.waitFor()
        if (full) await button(host, /^Download now · .+ MB$/).waitFor()
        let story = await rest('.board h2')
        assert.deepEqual(await moved(), still, `the party starts at its top ${what}, ${story}`)
        assert.deepEqual(await headings.allTextContents(), ['Player', 'Taps', 'Score'])
        for (const part of [result.getByRole('heading', { name: 'River wins', exact: true }), ...await headings.all(), ...named ? [of] : []]) {
          assert.ok(await inView(part) && await fits(part), `${await part.textContent()} shows ${what}, ${story}`)
        }
        assert.equal(await of.isVisible(), named, `the map and the mode of the result ${what}`)
        assert.ok(await inView(host.locator('.launch .primary')), `the main button shows ${what}, ${story}`)
        const first = result.locator('tbody tr').first()
        if (full && host.viewportSize()!.width === 640) {
          // Three buttons take a second line beside the picture of the map that was just picked. The first player is half a turn of the wheel away at most.
          assert.ok(await inView(host.locator('.stage .art')), `the new map keeps its picture ${what}, ${story}`)
          await host.mouse.move(320, 150)
          await host.mouse.wheel(0, 60)
          await host.waitForFunction(() => document.querySelector('.scroll')!.scrollTop >= 59)
        }
        story = await rest('.board h2')
        assert.ok(await inView(first), `the first player shows ${what}, ${story}`)
      }
      for (const size of [{ width: 640, height: 360 }, { width: 861, height: 400 }]) {
        const at = `at ${size.width} x ${size.height}`
        await host.setViewportSize(size)
        await shows(false, 'right after the round ' + at)
        await mode.selectOption({ label: 'Team taps' })
        await button(host, 'Launch').waitFor()
        await shows(true, 'with another mode ' + at)
        await mode.selectOption({ label: 'Map default' })
        await button(host, 'Rematch').waitFor()
        // Only the game differs. It is still to be downloaded, so its card has the most buttons.
        await chooseMap(host, 'Relay', 1)
        await button(host, 'Launch').waitFor()
        await shows(true, 'with another game ' + at, true)
        await chooseMap(host, 'Relay')
        await button(host, 'Rematch').waitFor()
      }

      // System fonts on Linux can make the same three buttons wider than the whole row.
      await host.addStyleTag({ content: '.content { scrollbar-width: none; border-right: 17px solid transparent }' })
      const actions = host.locator('.launch > .row .button:visible')
      async function fitsRow() {
        for (const action of await actions.all()) {
          const fits = await action.evaluate(node => {
            const box = node.getBoundingClientRect(), content = node.closest('.content')!
            const left = content.getBoundingClientRect().left + content.clientLeft
            return box.left >= left + 4 && box.right <= left + content.clientWidth - 4
          })
          assert.ok(fits, `${await action.textContent()} and its focus ring fit with wide text`)
        }
      }
      for (const spacing of [0.5, 1.5]) {
        await host.addStyleTag({ content: `.launch > .row .button { letter-spacing: ${spacing}px }` })
        for (const width of [320, 361, 375, 430, 431, 521, 640, 641]) {
          await host.setViewportSize({ width, height: 240 })
          assert.equal(await actions.count(), 3)
          await fitsRow()
          await askToLeave(host)
          await fitsRow()
          await host.keyboard.press('Escape')
          await button(host, 'Leave').waitFor()
          await button(host, 'Invite').waitFor()
        }
      }
    } finally {
      await close()
    }
  },

  /** In a low window whatever has the keyboard shows whole in the list of maps, in the preferences and under a notice. */
  async tight() {
    const { create, close } = await serve(4, 'modes')
    try {
      const host = await create('Morgan', 'Dash'), refuse = refusing(host)
      // A scroll bar that lies over the edge for a while is then in front of what is whole there.
      await host.addStyleTag({ content: '.content, .picker .list, .sheet > div:last-child { scrollbar-width: none }' })
      const backward = tabKey.replace('Tab', 'Shift+Tab')
      const notice = host.locator('.unsaved .notice'), dialog = host.getByRole('dialog'), sheet = host.locator('.sheet')
      /** What has the keyboard, and how much of it is out of sight. A map stands for its radio button, which nobody sees. */
      async function look(what: string, key = ''): Promise<string> {
        // Safari scrolls only after the key.
        if (engine === 'webkit') await host.waitForTimeout(100)
        const at = await host.evaluate(back => {
          const active = document.activeElement
          if (!active || active === document.body) return null
          const node = active.closest('.choice') ?? active, frame = node.closest('.picker .list, .detail, .picker, .sheet > div:last-child, .content') ?? document.documentElement
          const { left, top, right, bottom } = node.getBoundingClientRect(), x = (left + right) / 2, y = (top + bottom) / 2
          const start = frame.getBoundingClientRect().top + frame.clientTop
          // The name of a game stays above its maps, and a notice above the page.
          const over = node.matches('.choice') ? node.parentElement!.querySelector('h3') : node.closest('.unsaved') ? null : frame.querySelector(':scope > .unsaved')
          // On the way back a browser may bring the words of a text field into view without its edge.
          const spare = back && node.matches('input.field') ? 8 : 1
          return {
            name: node.querySelector('b')?.firstChild?.textContent || node.getAttribute('aria-label') || node.id || node.textContent || node.tagName,
            frame: node === frame, spare,
            cut: Math.max(start - top, (over?.getBoundingClientRect().bottom ?? start) - top, bottom - start - frame.clientHeight),
            front: [[x, top + spare], [x, bottom - spare], [left + 1, y], [right - 1, y]].map(([x, y]) => {
              const at = document.elementFromPoint(x!, y!)
              return node.contains(at) ? 'itself' : `${at?.tagName} ${at?.getAttribute('class')}`
            })
          }
        }, key === backward)
        // Some browsers also stop at what scrolls.
        if (!at || at.frame) return ''
        assert.ok(at.cut <= at.spare && at.front.every(part => part === 'itself'), `${at.name} is in view ${what}, ${at.cut} px cut off, in front ${at.front.join(', ')}`)
        return at.name
      }
      /** From one control to another with the keyboard. Every stop on the way shows whole. */
      async function walk(key: string, target: Locator, what: string) {
        const passed: string[] = []
        for (let i = 0; i < 60; i++) {
          await host.keyboard.press(key)
          passed.push(await look(`${what} after ${key}`, key))
          if (await target.evaluate(node => node === document.activeElement)) return
        }
        assert.fail(`${key} never reached its end ${what}, only ${passed.join(', ')}`)
      }

      /** Scrolls the list until a map stands this far below its top edge, whatever is above it there. */
      const scrollTo = (map: Locator, down: number) => map.evaluate((node, down) => {
        const list = node.closest('.list')!
        list.scrollTop += node.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop - down
        return list.scrollTop
      }, down)

      // Loop has one map, with the name of the first one of Dash. It is the last of the list, so the list has to scroll to it.
      const chooseLoop = async () => {
        await chooseMap(host, 'Relay', 1)
        await host.locator('.stage .tag', { hasText: 'Loop' }).waitFor({ state: 'attached' })
      }
      await chooseLoop()
      await host.locator('#party-mode').selectOption({ label: 'Team taps' })
      const double = dialog.locator('.choice', { hasText: 'Double' })
      // A press on the last bit of a map that shows takes that map, and nothing moves under the mouse. So a double click takes it too. This map has more to say than the one before it.
      for (const size of [{ width: 640, height: 240 }, { width: 390, height: 844 }, { width: 1280, height: 600 }]) {
        const at = `at ${size.width} x ${size.height}`
        await host.setViewportSize(size)
        await openMaps(host, at)
        const rested = await scrollTo(double, -10), box = (await double.boundingBox())!, spot = [box.x + box.width / 2, box.y + box.height - 8] as const
        assert.ok(size.height > 240 || rested > 0, `the list scrolls ${at}`)
        await host.mouse.click(...spot)
        await dialog.getByText('No Team taps on Double. It plays its default.', { exact: true }).waitFor()
        if (engine === 'webkit') await host.waitForTimeout(100)
        assert.ok(await double.getByRole('radio').isChecked(), `a press takes the map ${at}`)
        assert.deepEqual([await double.evaluate(node => node.closest('.list')!.scrollTop), await double.boundingBox()], [rested, box], `a press leaves the map where it is ${at}`)
        await host.mouse.dblclick(...spot)
        await mapsGone(host, `a double click ${at}`)
        await host.locator('.stage h2', { hasText: 'Double' }).waitFor()
        await chooseLoop()
      }

      for (const size of [{ width: 640, height: 240 }, { width: 520, height: 240 }, { width: 320, height: 240 }, { width: 520, height: 360 }, { width: 320, height: 568 }, { width: 390, height: 667 }]) {
        const at = `in the list at ${size.width} x ${size.height}`
        await host.setViewportSize(size)
        await openMaps(host, at)
        assert.equal(await look(at), 'Relay', `it opens at the map of the party ${at}`)
        // The browser finds the radio button of this one in view, although the name of its game lies over it.
        await scrollTo(double, 0)
        for (const [key, name] of [['ArrowUp', 'Double'], ['ArrowUp', 'Relay'], ['ArrowDown', 'Double']] as const) {
          await host.keyboard.press(key)
          assert.equal(await look(`${at} after ${key}`), name, `${key} goes on ${at}`)
        }
        if (size.width <= 520 && size.height === 240) assert.ok(await inView(dialog.getByText('No Team taps on Double. It plays its default.', { exact: true })), `what the party cannot do there shows ${at}`)
        await host.keyboard.press('ArrowDown')
        assert.equal(await look(`${at} after ArrowDown`), 'Relay', `ArrowDown goes on ${at}`)
        // Back into a list that someone scrolled with the mouse.
        await scrollTo(double, 0)
        await walk(tabKey, button(host, 'Cancel'), at)
        await walk(backward, dialog.locator(':checked'), at)
        const use = button(host, 'Use this map')
        await walk(tabKey, use, at)
        for (const control of [button(host, 'Cancel'), use]) assert.ok(await inView(control), `the buttons stay ${at}`)
        await host.keyboard.press('Escape')
        await mapsGone(host, `Escape ${at}`)
      }
      await host.locator('#party-mode').selectOption({ label: 'Map default' })

      // The first save that fails can come from far down a page. The notice is there at once, and takes neither the keyboard nor its place.
      await host.locator('.rail .settings').click()
      await host.getByRole('combobox', { name: 'Section' }).selectOption('Game settings')
      await host.getByRole('combobox', { name: 'Settings for' }).selectOption('Loop')
      const volume = host.locator('#loop-local-volume')
      for (const width of [640, 520, 320]) {
        const at = `in Settings at ${width} x 240`
        await host.setViewportSize({ width, height: 240 })
        // Safari brings a field that selects itself into view when Tab is let go, and a player gets there no other way. After the first size it still has the keyboard.
        if (width === 640) await walk(tabKey, volume, at)
        const before = await host.locator('.content').evaluate(node => node.scrollTop)
        assert.ok(before > 100, `the field is far down ${at}, ${before}`)
        await refuse('setItem', true)
        await host.keyboard.press('ArrowUp')
        await notice.waitFor()
        assert.ok(await inView(notice), `the notice shows at once ${at}`)
        const { height } = (await notice.boundingBox())!
        assert.ok(height <= 48, `the notice stays compact ${at}, ${height}`)
        const warning = notice.locator('p')
        assert.match(await warning.innerText(), /Closing GameLobby discards changes/)
        assert.ok(await fits(warning), `the full warning is readable ${at}`)
        assert.equal(await look(`${at} under a new notice`), 'loop-local-volume', `the keyboard stays ${at}`)
        const last = host.locator('.content :is(button, input, select):not(:disabled, [tabindex="-1"])').last(), dismiss = button(host, 'Dismiss')
        await walk(tabKey, last, at)
        assert.ok(await inView(notice), `the notice stays at the end of the page ${at}`)
        await walk(backward, dismiss, at)
        await host.keyboard.press('Enter')
        await notice.waitFor({ state: 'detached' })
        assert.notEqual(await host.evaluate(() => document.activeElement?.tagName), 'BODY', `the keyboard keeps a place ${at}`)
        // Once something is saved, the next refusal is news again.
        await refuse('setItem', false)
        await walk(tabKey, volume, at)
        await host.keyboard.press('ArrowDown')
      }

      // The same beside a game, where the notice stands above the fields.
      await toPage(host, 'party')
      await button(host, 'Launch').press('Enter')
      await playing(host)
      for (const width of [640, 320]) {
        const at = `in the preferences at ${width} x 240`
        await host.setViewportSize({ width, height: 240 })
        await button(host, 'Preferences').press('Enter')
        await sheet.waitFor()
        const end = sheet.getByRole('button', { name: 'Close', exact: true }), field = host.locator('#match-volume')
        await walk(tabKey, end, at)
        await walk(backward, field, at)
        await refuse('setItem', true)
        await host.keyboard.press('ArrowUp')
        await notice.waitFor()
        assert.ok(await inView(notice), `the notice shows at once ${at}`)
        assert.equal(await look(`${at} under a new notice`), 'match-volume', `the keyboard stays ${at}`)
        await walk(tabKey, end, at)
        await walk(backward, button(host, 'Dismiss'), at)
        await host.keyboard.press('Enter')
        await notice.waitFor({ state: 'detached' })
        assert.ok(await sheet.evaluate(node => node.contains(document.activeElement)), `the keyboard stays in the sheet ${at}`)
        await refuse('setItem', false)
        await field.press('ArrowDown')
        await host.keyboard.press('Escape')
        await sheet.waitFor({ state: 'detached' })
      }
    } finally {
      await close()
    }
  },

  /** In the lowest window a map shows whole with everything there is to say about it, and two maps fit together. */
  async remarks() {
    const { create, close } = await serve(4, 'sizes')
    try {
      const host = await create('Pim', 'Trio')
      for (const friend of ['Zoë', 'Kai']) await invite(host, friend)
      // A scroll bar that lies over the edge for a while is then in front of what is whole there.
      await host.addStyleTag({ content: '.picker :is(.list, .detail) { scrollbar-width: none }' })
      // The first one that has Pair in it is a map for pairs.
      await chooseMap(host, 'Pair', 1)
      await host.locator('.stage h2', { hasText: 'Pair' }).waitFor()
      const dialog = host.getByRole('dialog'), rows = dialog.locator('.choice'), names = ['Relay', 'Double', 'Pair', 'Square', 'Circle']
      const scrolled = () => dialog.locator('.list').evaluate(node => node.scrollTop)
      for (const size of [{ width: 640, height: 240 }, { width: 520, height: 240 }, { width: 320, height: 240 }, { width: 320, height: 320 }, { width: 1280, height: 240 }]) {
        const at = `in the list at ${size.width} x ${size.height}`
        /** The map with the keyboard. */
        const shows = async (index: number) => {
          // Safari scrolls only after the key.
          if (engine === 'webkit') await host.waitForTimeout(100)
          const row = rows.nth(index)
          assert.ok(await row.getByRole('radio').evaluate(node => node === document.activeElement), `${names[index]} has the keyboard ${at}`)
          assert.ok(await inView(row), `${names[index]} shows whole ${at}`)
        }
        await host.setViewportSize(size)
        await openMaps(host, at)
        await shows(2)
        const remarks = rows.nth(2).locator('small')
        assert.deepEqual(await remarks.allTextContents(), ['Current', 'Some friends will sit out'])
        for (const remark of await remarks.all()) assert.ok(await inView(remark), `${await remark.textContent()} shows ${at}`)
        assert.ok(await inView(dialog.getByText('Your party has 3 players. This map holds 2.', { exact: true })), `the warning shows ${at}`)
        for (const name of ['Cancel', 'Use this map']) assert.ok(await inView(button(host, name)), `${name} shows ${at}`)
        for (const index of [3, 4]) {
          await host.keyboard.press('ArrowDown')
          await shows(index)
        }
        assert.ok(await inView(rows.nth(3)), `two maps fit together ${at}`)
        for (const index of [3, 2, 1, 0]) {
          await host.keyboard.press('ArrowUp')
          await shows(index)
        }
        // The first map stands below the name of its game with nothing scrolled, and the next one is there already.
        assert.equal(await scrolled(), 0, `the first map is at the top ${at}`)
        assert.ok(await inView(dialog.getByRole('heading', { name: 'Signal', exact: true })), `the name of its game shows ${at}`)
        await host.keyboard.press('ArrowDown')
        await shows(1)
        assert.equal(await scrolled(), 0, `nothing scrolls for a map that shows ${at}`)
        // Past either end the list goes round. In Safari it stops there.
        if (engine !== 'webkit') {
          await host.keyboard.press('ArrowUp')
          await host.keyboard.press('ArrowUp')
          await shows(4)
          await host.keyboard.press('ArrowDown')
          await shows(0)
        }
        assert.equal(await scrolled(), 0, `the first map is at the top again ${at}`)
        await host.keyboard.press('Escape')
        await mapsGone(host, `Escape ${at}`)
      }
    } finally {
      await close()
    }
  },

  /** Arena's longest names show whole with everything there is to say about them. Everyone hears why a party cannot launch and who has no place, until its size is right again. */
  async named() {
    const { create, close } = await serve(4, 'named')
    try {
      const host = await create('Pim', 'Arena'), zoe = await invite(host, 'Zoë')
      /** All that stands beside Launch, so an extra line fails too. */
      const says = (page: Page, ...lines: string[]) => page.waitForFunction(wanted =>
        [...document.querySelectorAll('.launch .state > *')].map(part => part.textContent).filter(Boolean).join(' | ') === wanted, lines.join(' | '))
        .catch(cause => { throw new Error(`The launch bar does not say ${lines.join(' | ')}`, { cause }) })
      const usual = async () => {
        await says(host, 'Ready to launch.')
        await says(zoe, 'Waiting for Pim to launch.')
        assert.ok(await button(host, 'Launch').isEnabled())
      }
      const barHeight = () => zoe.locator('.launch').evaluate(node => node.getBoundingClientRect().height)
      const instead = 'No Deathmatch on Counterweight. It plays Last team standing.'

      const dialog = host.getByRole('dialog'), row = dialog.locator('.choice', { hasText: 'Counterweight' }), detail = dialog.locator('.detail')
      /** What is wrong with the words of a map. Its name takes one line, no words lie over others, and none leave the row. */
      const clashes = (row: Locator) => row.evaluate(node => {
        const edge = node.getBoundingClientRect(), hidden: string[] = []
        const words = [node.querySelector('b')!.firstChild!, ...node.querySelectorAll('small, span')].flatMap((part, index) => {
          const range = document.createRange()
          range.selectNodeContents(part)
          const lines = [...range.getClientRects()].filter(({ width }) => width)
          // Only the number of players may be left out.
          if (!lines.length && part.parentNode !== node) hidden.push(`${part.textContent} is hidden`)
          return lines.map(({ left, top, right, bottom }) => ({ index, text: part.textContent, left, top, right, bottom }))
        })
        return [
          ...hidden,
          ...words.filter(({ index }) => !index).slice(1).map(() => 'the name is broken'),
          ...words.filter(one => one.left < edge.left - 1 || one.right > edge.right + 1 || one.top < edge.top - 1 || one.bottom > edge.bottom + 1).map(one => `${one.text} leaves the row`),
          // The boxes of two lines of text may touch.
          ...words.flatMap(one => words.filter(other => one.index < other.index && Math.min(one.right, other.right) - Math.max(one.left, other.left) > 1 &&
            Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top) > 3).map(other => `${one.text} lies over ${other.text}`))
        ]
      })

      // Its name and its mode alone already need more than one line in some windows.
      for (const [chosen, here, there] of [['Map default', 'Floods', 'Last team standing'], ['Team deathmatch', 'Team deathmatch', 'Team deathmatch']] as const) {
        await host.locator('#party-mode').selectOption({ label: chosen })
        await host.locator('.stage .facts span').getByText(here, { exact: true }).waitFor()
        for (const [width, height] of [[360, 800], [521, 800], [641, 600]] as const) {
          await host.setViewportSize({ width, height })
          await openMaps(host, `${there} at ${width} x ${height}`)
          assert.deepEqual(await row.locator('b, small, div > span').allTextContents(), ['Counterweight', there])
          assert.deepEqual(await clashes(row), [], `${there} has its own place at ${width} x ${height}`)
          await host.keyboard.press('Escape')
          await mapsGone(host, `Escape, ${there} at ${width} x ${height}`)
        }
      }
      await host.locator('#party-mode').selectOption({ label: 'Map default' })
      await host.setViewportSize({ width: 1280, height: 800 })

      const kai = await invite(host, 'Kai'), everyone = [host, zoe, kai]
      await usual()
      const height = await barHeight()
      await chooseMap(host, 'Heliostat')
      for (const page of everyone) await says(page, 'Needs 1 more player.')
      await chooseMap(host, 'Sluice')
      await usual()
      await chooseMap(host, 'Counterweight')
      const without = 'All places are taken. You are waiting for one.'
      await usual()
      await says(kai, without)
      assert.equal(await barHeight(), height, 'the bar keeps its height')
      await host.locator('#party-mode').selectOption({ label: 'Deathmatch' })
      for (const [page, line] of [[host, 'Ready to launch.'], [zoe, 'Waiting for Pim to launch.'], [kai, without]] as const) await says(page, line, instead)

      /** Every line of these words, and whether all of it is in sight. */
      const sight = (parts: Locator) => parts.evaluateAll(nodes => nodes.flatMap((node, part) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const lines = [...range.getClientRects()].filter(({ width }) => width)
        // Words that are not there at all never come into sight either.
        return lines.length ? lines.map(({ left, top, width, bottom }, line) => ({ line: `${part}/${line}`,
          shows: [top + 3, bottom - 3].every(y => node.contains(document.elementFromPoint(left + width / 2, y))) })) : [{ line: `${part}`, shows: false }]
      }))
      /** Goes on with a key until every line of these words has been in sight. */
      async function reads(page: Page, parts: Locator, key: string, at: string) {
        const seen = new Set<string>()
        for (let i = 0; i < 12; i++) {
          const lines = await sight(parts)
          for (const { line, shows } of lines) if (shows) seen.add(line)
          if (lines.length && seen.size === lines.length) return
          await page.keyboard.press(key)
          // Some browsers glide to where a key takes them.
          await page.waitForTimeout(400)
        }
        assert.fail(`${key} does not show every line ${at}, only ${[...seen].join(', ')}`)
      }

      // A scroll bar that lies over the edge for a while is then in front of what is whole there.
      // Reserve a classic scrollbar in the lowest windows and test the column transition with a wider font.
      await host.addStyleTag({ content: `
        .picker :is(.list, .detail) { scrollbar-width: none }
        @media (max-height: 321px), (min-width: 860px) { .picker .list { padding-right: 17px } }
        @media (min-width: 860px) { .choice b { letter-spacing: 1px } }
      ` })
      const messages = detail.locator('.note, .mistake')
      // The lowest windows, phones, and both sides of every width where the picker changes its columns.
      for (const [width, height] of [[320, 240], [521, 240], [641, 240], [320, 321], [320, 340], [320, 361], [320, 372], [320, 568], [360, 800], [390, 844], [412, 915], [520, 900], [521, 800], [640, 800], [641, 600], [860, 600], [861, 600], [930, 600], [931, 600]] as const) {
        const at = `in the list at ${width} x ${height}`
        await host.setViewportSize({ width, height })
        await openMaps(host, at)
        // Safari scrolls only after the key.
        if (engine === 'webkit') await host.waitForTimeout(100)
        assert.ok(await row.getByRole('radio').evaluate(node => node === document.activeElement), `Counterweight has the keyboard ${at}`)
        assert.deepEqual(await row.locator('b, small, div > span').evaluateAll(parts => parts.map(part => part.firstChild!.textContent)),
          ['Counterweight', 'Current', 'Some friends will sit out', 'Last team standing'])
        assert.ok(await inView(row), `Counterweight shows whole ${at}`)
        assert.deepEqual(await clashes(row), [], `every word of Counterweight has its own place ${at}`)

        assert.deepEqual(await messages.allTextContents(), [instead, 'Your party has 3 players. This map holds 2.'])
        if (width <= 520 && height >= 340) for (const message of await messages.all()) assert.ok(await inView(message), `${await message.textContent()} shows at once ${at}`)
        // Beside the list the lines are so close that the empty edge of one can lie over the next.
        if (width > 520 && height <= 320) assert.deepEqual((await sight(messages)).filter(({ shows }) => !shows), [], `every line shows at once ${at}`)
        await host.keyboard.press(tabKey)
        assert.ok(await detail.evaluate(node => node === document.activeElement), `the details come after the list ${at}`)
        await reads(host, messages, 'PageDown', at)
        for (const name of ['Cancel', 'Use this map']) {
          await host.keyboard.press(tabKey)
          assert.ok(await button(host, name).evaluate(node => node === document.activeElement), `${name} comes next ${at}`)
          assert.ok(await inView(button(host, name)), `${name} shows ${at}`)
        }
        await host.keyboard.press('Escape')
        await mapsGone(host, `Escape ${at}`)
      }

      // The card, for who chooses and who does not. A friend without a mouse reads the reason beside Leave.
      for (const page of [host, zoe]) for (const height of [568, 240]) {
        const at = `at 320 x ${height}`
        await page.setViewportSize({ width: 320, height })
        assert.ok(await page.locator('.stage h2').evaluate(node => {
          const range = document.createRange()
          range.selectNodeContents(node)
          return range.getClientRects().length === 1 && range.getBoundingClientRect().right <= node.closest('.stage')!.getBoundingClientRect().right - 8
        }), `the name fits on the card ${at}`)
      }
      await zoe.locator('h1').focus()
      await keyboard(zoe).reach('Leave')
      // Safari scrolls only after the key. Another key before that would keep the page where it was.
      if (engine === 'webkit') await zoe.waitForTimeout(100)
      assert.ok(await inView(button(zoe, 'Leave')), 'Leave shows with the keyboard at 320 x 240')
      await reads(zoe, zoe.locator('.launch .state > p:not(:empty)'), 'PageUp', 'beside Leave at 320 x 240')

      // With the right size everything is as usual again.
      for (const page of [host, zoe]) await page.setViewportSize({ width: 1280, height: 800 })
      await host.locator('#party-mode').selectOption({ label: 'Map default' })
      await usual()
      await says(kai, without)
      await button(kai, 'Leave').click()
      await button(kai, 'Leave the party?').click()
      await usual()
      assert.equal(await barHeight(), height)
      await button(host, 'Change game or map').click()
      await dialog.waitFor()
      assert.deepEqual(await row.locator('small').allTextContents(), ['Current'])
      assert.equal(await messages.count(), 0)
    } finally {
      await close()
    }
  },

  /** A guest chooses no game, and still reads the whole library with the keyboard alone. */
  async browse() {
    const { create, close } = await serve(4, 'other')
    try {
      const host = await create('Morgan'), guest = await invite(host, 'River')
      // Too low for the page, and high enough to keep the launch bar and the tabs in their own place.
      await guest.setViewportSize({ width: 700, height: 360 })
      const page = guest.locator('.library'), last = page.locator('.game, .map').last(), tabs = page.locator('.tabs')
      const { back } = keyboard(guest)
      await back('Games')
      await guest.keyboard.press('Enter')
      await tabs.waitFor()
      assert.equal(await inView(last), false, 'the page has to scroll')
      // Tab alone. In Safari that passes over buttons, and has to stop here.
      for (let i = 0; i < 8 && !await page.locator(':focus:not(h1)').count(); i++) await guest.keyboard.press('Tab')
      assert.equal(await page.locator(':focus:not(h1)').count(), 1, 'Tab reaches the library')
      // The stop itself can already bring out the last map, in Safari only after the key. So the way down counts from the tabs.
      await guest.waitForTimeout(400)
      for (const [key, part, what] of [['PageUp', tabs, 'the tabs'], ['PageDown', last, 'the last map'], ['PageUp', tabs, 'the tabs']] as const) {
        for (let i = 0; i < 8 && !await inView(part); i++) {
          await guest.keyboard.press(key)
          // Some browsers glide to where a key takes them.
          await guest.waitForTimeout(400)
        }
        assert.ok(await inView(part), `${key} shows ${what}`)
      }
    } finally {
      await close()
    }
  },

  /** A browser tells only after a moment that the list of maps closed. Whoever opens it again before that gets a new list, and the late news leaves it open. */
  async reopens({ create }) {
    const host = await create('Pim'), dialog = host.getByRole('dialog'), opener = button(host, 'Change game or map')
    const double = dialog.locator('.choice', { hasText: 'Double' }).first()
    /** Closes the list and presses its button in one go, so no browser can tell in between. Then it waits for the news and for what the page makes of it. */
    const again = (how: 'close' | 'use') => host.evaluate(async how => {
      const list = document.querySelector<HTMLDialogElement>('.picker')!, opener = document.querySelector<HTMLButtonElement>('.stage .actions button')!
      // A browser may keep the news of a list that has left the page to itself.
      const told = Promise.race([new Promise(done => list.addEventListener('close', done, { once: true })), new Promise(done => setTimeout(done, 1000))])
      if (how === 'use') list.querySelector<HTMLButtonElement>('.primary')!.click()
      else list.close()
      const closed = !list.open
      opener.click()
      await told
      // So that news comes here in every browser.
      if (!list.isConnected) list.dispatchEvent(new Event('close'))
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
      return closed
    }, how)
    /** One list is open, at the map of the party when it opened, whatever was marked in the last one. */
    async function isOpen(after: string, radio = dialog.getByRole('radio').first()) {
      assert.equal(await dialog.count(), 1, `the list of maps is open again right after ${after}`)
      assert.equal(await host.locator('.picker').count(), 1, `the last list is gone after ${after}`)
      assert.ok(await radio.isChecked() && await radio.evaluate(node => node === document.activeElement), `the list starts anew after ${after}`)
    }

    await openMaps(host, 'before closing it')
    await double.click()
    assert.ok(await double.getByRole('radio').isChecked())
    assert.ok(await again('close'), 'the first list closed')
    await isOpen('closing it')

    await double.click()
    assert.ok(await again('use'), 'the choice closed the list')
    // The choice counts, and the open list goes along with it.
    await double.getByText('Current', { exact: true }).waitFor()
    await isOpen('choosing a map', double.getByRole('radio'))
    await host.keyboard.press('Escape')
    await mapsGone(host, 'Escape')
    await host.locator('.stage h2', { hasText: 'Double' }).waitFor()
    assert.ok(await opener.evaluate(node => node === document.activeElement), 'the keyboard is back on the button')
    // It still opens and closes as ever.
    await openMaps(host, 'once more')
    await host.keyboard.press('Escape')
    await mapsGone(host, 'the last Escape')
  },

  /** A computer with two processors has room for one game. The next party hears why it has to wait, and can start after that. */
  async crowded() {
    const { create, close } = await serve(2)
    try {
      const first = await create('Ilse'), second = await create('Joost')
      await button(first, 'Launch').click()
      await playing(first)
      await button(second, 'Launch').click()
      await second.getByText('The host is running too many games. Try again after a round ends.').waitFor()
      await heading(second, 'Your party').waitFor()
      assert.equal(await first.locator('iframe').count(), 1, 'the running game goes on')
      await button(first, 'End match').click()
      await button(first, 'End for everyone?').click()
      await heading(first, 'Your party').waitFor()
      await button(second, 'Launch').click()
      await playing(second)
      assert.equal(await second.getByText('running too many games').count(), 0)
    } finally {
      await close()
    }
  },

  /** The line beside Launch says who else will play, for as long as that is true. */
  async bots({ create }) {
    const line = (page: Page, text: string) => page.locator('.launch').getByText(text, { exact: true }).waitFor()
    const plain = await create('Noor')
    await line(plain, 'Ready to launch.')
    const host = await create('Kit', 'Orbit')
    await line(host, 'Ready to launch. 2 bots will join.')
    const guest = await invite(host, 'Ash')
    await line(host, 'Ready to launch. 1 bot will join.')
    await line(guest, 'Waiting for Kit to launch. 1 bot will join.')
    const number = host.locator('.setting', { hasText: 'Fill with bots up to' }).locator('input:not([type=range])')
    const set = async (value: string) => { await number.fill(value); await number.press('Enter') }
    await set('8')
    await line(host, 'Ready to launch. 6 bots will join.')
    await line(guest, 'Waiting for Kit to launch. 6 bots will join.')
    await set('0')
    await line(host, 'Ready to launch.')
    await line(guest, 'Waiting for Kit to launch.')
    await button(host, 'Sit out').click()
    await line(host, 'Ready to launch without you.')
    await button(host, 'Join round').click()
    await line(host, 'Ready to launch.')
    await button(guest, 'Leave').click()
    await button(guest, 'Leave the party?').click()
    await line(host, 'Ready to launch alone, without bots.')
    // Open seats stay open, whatever fills the match.
    await set('8')
    await line(host, 'Ready to launch. 7 bots will join.')
    assert.equal(await host.locator('.sides .open').count(), 7)
    // What stops a launch says nothing about bots.
    await chooseMap(host, 'Double', 1)
    await line(host, 'Needs 1 more player.')
    assert.equal(await host.locator('.launch').getByText(/bot/).count(), 0)
  },

  /** A smaller map shows fewer bots and forgets nothing. The host's number is back on the next map that holds it. */
  async caps() {
    const { create, close } = await serve(4, 'caps')
    try {
      const host = await create('Kit', 'Crew'), guest = await invite(host, 'Ash')
      const line = (page: Page, text: string) => page.locator('.launch').getByText(text, { exact: true }).waitFor()
      const setting = (page: Page, label = 'Fill with bots up to') => page.locator('.setting', { hasText: label })
      const number = (label?: string) => setting(host, label).getByRole('spinbutton')
      const shows = async (value: string, hint = true, label?: string) => {
        await host.waitForFunction(([id, value]) => (document.getElementById(id!) as HTMLInputElement | null)?.value === value, [await number(label).getAttribute('id'), value])
        assert.equal(await setting(host, label).getByText('Up to 6 players on this map.').count(), hint ? 1 : 0)
      }
      const set = async (value: string) => { await number().fill(value); await number().press('Enter') }
      const go = async (name: string) => {
        await chooseMap(host, name)
        await host.locator('.stage h2', { hasText: name }).waitFor()
      }
      await set('8')
      await line(host, 'Ready to launch. 6 bots will join.')
      await shows('8', false)

      await go('Cabin')
      await line(host, 'Ready to launch. 4 bots will join.')
      await shows('6')
      assert.equal(await number().getAttribute('aria-valuemax'), '6')
      assert.equal(await setting(host).locator('input[type=range]').getAttribute('max'), '6')
      const about = await number().getAttribute('aria-describedby')
      assert.equal(await host.locator('#' + about).innerText(), 'Up to 6 players on this map.')
      await line(guest, 'Waiting for Kit to launch. 4 bots will join.')
      assert.equal(await setting(guest).locator('.value').innerText(), '6')
      // Going through the field changes nothing, and neither does asking for more than fits.
      await number().focus()
      await number().press('ArrowUp')
      await number().press('Tab')
      await set('8')
      await shows('6')
      await go('Wide')
      await line(host, 'Ready to launch. 6 bots will join.')
      await shows('8', false)

      // A number the host picks there is a new choice.
      await go('Cabin')
      await shows('6')
      await number().press('ArrowDown')
      await line(host, 'Ready to launch. 3 bots will join.')
      await shows('5')
      await go('Wide')
      await line(host, 'Ready to launch. 3 bots will join.')
      await shows('5', false)

      const pairs = 'Fill by four up to'
      await number(pairs).fill('8')
      await number(pairs).press('Enter')
      await go('Raft')
      await line(host, 'Ready to launch. 4 bots will join.')
      await shows('8', true, pairs)
      assert.equal(await setting(host).getByText('on this map').count(), 0, 'only the setting this map names')
    } finally {
      await close()
    }
  },

  async teams({ create }) {
    const canCapture = engine !== 'webkit' || await checkWebKitPointer(browser)
    if (!canCapture) console.log('SKIP  WebKit denied pointer lock even outside the game.')
    const host = await create('Kit', 'Orbit')
    const guest = await invite(host, 'Ash')
    await chooseMap(host, 'Double', 1)
    await heading(guest, 'Double').first().waitFor()
    const side = (page: Page, team: string) => page.locator('.sides > div', { has: page.locator('h3', { hasText: team }) })
    const from = await side(host, 'Sun').getByText('Ash').count() ? 'Sun' : 'Moon'
    const to = from === 'Sun' ? 'Moon' : 'Sun'
    await button(guest, `Join ${to}`).click()
    await side(host, to).getByText('Ash').waitFor()
    // What stops a launch comes before any advice about even teams, even with filling on.
    const caution = (page: Page, hasText?: RegExp) => page.locator('.launch .uneven', { hasText })
    const fill = host.getByRole('switch', { name: 'Fill teams' })
    for (const on of [false, true]) {
      await fill.setChecked(on)
      await guest.locator('.setting', { hasText: 'Fill teams' }).getByText(on ? 'On' : 'Off', { exact: true }).waitFor()
      await host.locator('.launch').getByText('Each team needs a player.').waitFor()
      assert.ok(await button(host, 'Launch').isDisabled())
      for (const page of [host, guest]) assert.equal(await caution(page).textContent(), '')
      // The guest can solve it too.
      await guest.locator('.launch').getByText('Each team needs a player.').waitFor()
    }
    await fill.uncheck()
    await button(guest, `Join ${from}`).click()
    await side(host, from).getByText('Ash').waitFor()

    // Uneven teams are a warning for everyone. Players resolve it, or launch as they are.
    assert.equal(await caution(host).textContent(), '')
    const third = await invite(host, 'Noor')
    const odd = /^Uneven teams: (Sun 2, Moon 1|Sun 1, Moon 2)\./
    for (const page of [guest, third]) await caution(page, odd).waitFor()
    await caution(host, odd).filter({ hasText: / Turn on "Fill teams" to even them out\.$/ }).waitFor()
    assert.ok(await button(host, 'Launch').isEnabled())
    await host.getByText('Ready to launch.', { exact: true }).waitFor()
    await fill.check()
    for (const page of [host, guest, third]) await caution(page, /./).waitFor({ state: 'detached' })
    await host.getByText('Ready to launch. 1 bot will join.', { exact: true }).waitFor()
    await third.getByText('Waiting for Kit to launch. 1 bot will join.', { exact: true }).waitFor()
    await fill.uncheck()
    await caution(host, odd).waitFor()
    await button(host, 'Launch').click()
    await Promise.all([host, guest, third].map(playing))
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await caution(host, odd).waitFor()
    const fourth = await invite(host, 'Jules')
    await caution(host, /./).waitFor({ state: 'detached' })
    const joined = await side(fourth, 'Sun').getByText('Jules').count() ? 'Moon' : 'Sun'
    await button(fourth, `Join ${joined}`).click()
    await caution(fourth, /^Uneven teams: (Sun 3, Moon 1|Sun 1, Moon 3)\. You can join (Sun|Moon)\.$/).waitFor()
    await caution(host, / can join (Sun|Moon)\.$/).waitFor()
    await button(fourth, joined === 'Sun' ? 'Join Moon' : 'Join Sun').click()
    await caution(host, /./).waitFor({ state: 'detached' })
    for (const [page, left] of [[third, 3], [fourth, 2]] as const) {
      await button(page, 'Leave').click()
      await button(page, 'Leave the party?').click()
      // A window that closes before its goodbye arrives keeps its place for a while.
      await host.locator('.board header').getByText(`${left} of `).waitFor()
      await page.context().close()
    }
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    if (canCapture) {
      await game(host).getByText('Capture').click()
      // Read at once: another test window can take the focus, and with it the lock, at any moment.
      await host.waitForFunction(() => {
        const { x, y, width, height } = document.querySelector('iframe')!.getBoundingClientRect()
        return document.getElementById('app')!.hidden && !x && !y && width === innerWidth && height === innerHeight
      })
      await game(host).locator('body').evaluate(() => document.exitPointerLock())
      await host.locator('.matchbar').waitFor()
    }
    await button(host, 'Preferences').click()
    const volume = host.getByRole('spinbutton', { name: 'Volume' })
    assert.equal(await host.evaluate(() => document.activeElement?.className), 'sheet', 'focus moves into the sheet')
    await host.keyboard.press('Escape')
    await volume.waitFor({ state: 'detached' })
    const keysInGame = () => host.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
    await keysInGame()
    await button(host, 'Preferences').press('Enter')
    await volume.waitFor()
    await button(host, 'Preferences').press('Space')
    await volume.waitFor({ state: 'detached' })
    await keysInGame()
    await button(host, 'Preferences').click()
    await volume.fill('0.34')
    await volume.press('Enter')
    await game(host).locator('body[data-local*="0.3"]').waitFor()
    assert.equal(await volume.inputValue(), '0.3', 'a value in between settles on a step')
    await volume.press('ArrowUp')
    await game(host).locator('body[data-local*="0.4"]').waitFor()
    await volume.fill('0.3000000001')
    await volume.press('Enter')
    await game(host).locator('body[data-local*="0.3000000001"]').waitFor()
    await volume.fill('0,8')
    await volume.press('Enter')
    await game(host).locator('body[data-local*="0.8"]').waitFor()
    await button(host, 'Close').click()
    await keysInGame()
    await game(guest).getByText('Tap').click()
    await game(guest).getByText('Tap').click()
    await heading(host, `${from} wins`).waitFor()
    await host.getByRole('radio', { name: 'Players' }).check()
    await side(host, from).getByText('Ash').waitFor()
  },

  /** Answers arrive late and in order, as they do from a friend across town. */
  async delays({ base, create }) {
    const context = await newContext()
    const page = await context.newPage()
    let delay = 0
    await page.routeWebSocket('**/ws*', socket => {
      const server = socket.connectToServer()
      server.onMessage(message => void setTimeout(() => socket.send(message), delay))
    })
    await page.goto(base)
    await enterName(page, 'Imke')
    await createParty(page, 'Signal')
    await heading(page, 'Your party').waitFor()
    delay = 400
    const target = page.getByRole('spinbutton', { name: 'Target' })
    for (let i = 0; i < 3; i++) {
      await target.press('ArrowUp')
      await page.waitForTimeout(250)
    }
    assert.equal(await target.inputValue(), '6', 'an answer to an older step does not undo a newer one')
    await page.getByRole('switch', { name: 'Practice' }).check()
    await page.waitForTimeout(2500)
    assert.equal(await target.inputValue(), '6')
    const witness = await invite(page, 'Els')
    await witness.locator('.setting', { hasText: 'Target' }).getByText('6', { exact: true }).waitFor()
    await witness.locator('.setting', { hasText: 'Practice' }).getByText('On', { exact: true }).waitFor()
    // The host never answers this one, so its own word returns.
    delay = 60_000
    await target.press('ArrowUp')
    assert.equal(await target.inputValue(), '7')
    await page.waitForFunction(() => (document.querySelector('[id^="map-"][role="spinbutton"]') as HTMLInputElement).value === '6')
    delay = 400

    const other = await create('Teun')
    const link = await other.getByLabel('Invite link').inputValue()
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await page.goto(link)
    await button(page, 'Join party').waitFor()
    await page.reload()
    await button(page, 'Join party').waitFor()
    // Long enough to press Not now on a busy computer.
    delay = 2500
    await button(page, 'Join party').click()
    await page.waitForTimeout(150)
    assert.equal(await button(page, 'Joining').isDisabled(), true, 'one join at a time')
    await button(page, 'Not now').click()
    await page.waitForTimeout(3000)
    delay = 0
    await heading(page, 'Games').waitFor()
    assert.equal(await other.locator('.members .name').count(), 1, 'not now means not now')

    // An invitation that fails stays in view, also when it replaced a party.
    await createParty(page, 'Signal')
    await heading(page, 'Your party').waitFor()
    await page.evaluate(() => { location.hash = '#join=AAAABBBB' })
    await button(page, 'Join party').click()
    await page.getByRole('alert').waitFor()
    await button(page, 'Join party').waitFor()
  },

  /** Fetching a game ahead stays out of the way and never asks for a map. */
  async ahead({ base, open }) {
    const page = await open('Ties')
    const asked: string[] = []
    page.on('request', request => asked.push(new URL(request.url()).pathname))
    let mode: 'fail' | 'stall' | 'pass' = 'fail'
    await page.route('**/files/**', route => mode === 'fail' ? route.abort() : mode === 'pass' ? route.continue() : undefined)
    await toDownloads(page)
    const files = page.getByRole('region', { name: 'Downloads' })
    await button(page, 'Download Signal').click()
    await files.getByRole('alert').filter({ hasText: 'did not finish' }).waitFor()
    mode = 'stall'
    await button(page, 'Try again: Signal').click()
    await button(page, 'Cancel the Signal download').waitFor()
    assert.equal(await button(page, 'Download Orbit').isDisabled(), true, 'one game at a time')
    await button(page, 'Games').click()
    await toDownloads(page)
    await button(page, 'Cancel the Signal download').click()
    await button(page, 'Download Signal').waitFor()
    assert.equal(await files.getByRole('alert').count(), 0, 'a cancelled download is not a mistake')

    // A launch goes first and says nothing about it.
    await button(page, 'Download Orbit').click()
    await button(page, 'Cancel the Orbit download').waitFor()
    await button(page, 'Games').click()
    await createParty(page, 'Signal')
    await button(page, 'Launch').click()
    await page.locator('.loading').waitFor()
    await button(page, 'Preferences').press('Enter')
    await page.locator('.sheet').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.sheet').waitFor({ state: 'detached' })
    // Before the start, focus returns to the opener.
    await page.waitForFunction(() => document.activeElement?.id === 'open-preferences')
    await button(page, 'End match').click()
    await button(page, 'End for everyone?').click()
    await toDownloads(page)
    await button(page, 'Download Orbit').waitFor()
    assert.equal(await files.getByRole('alert').count(), 0)

    mode = 'pass'
    asked.length = 0
    await button(page, 'Download Signal').press('Enter')
    await files.locator('.setting', { hasText: 'Signal' }).getByText('Downloaded', { exact: true }).waitFor()
    assert.equal(await button(page, 'Download Signal').count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Downloaded', 'the keyboard keeps its place')
    const cores: Record<string, { digest: string }[]> = await page.evaluate(() => fetch('/cores.json').then(response => response.json()))
    const own = cores.signal!.map(file => '/files/' + file.digest.replaceAll('+', '-').replaceAll('/', '_'))
    assert.deepEqual([...new Set(asked.filter(path => path.startsWith('/files/')))].filter(path => !own.includes(path)), [], 'only the core, never a map')
    // Without the list of games, what was known still holds, also on a return to this page.
    await page.route('**/cores.json', route => route.abort())
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await button(page, 'Games').click()
    await toDownloads(page)
    await page.waitForTimeout(300)
    await files.locator('.setting', { hasText: 'Signal' }).getByText('Downloaded', { exact: true }).waitFor()
    // One finishes, the next starts, and the network goes before anyone could look.
    let lists = 0, gone = false
    const held: (() => Promise<void>)[] = []
    await page.route('**/cores.json', route => ++lists === 1 ? route.continue() : gone ? route.abort() : void held.push(() => route.abort()))
    await page.reload()
    await toDownloads(page)
    await button(page, 'Download Orbit').waitFor()
    await button(page, 'Clear game files').click()
    await button(page, 'Clear all?').click()
    lists = 0
    await button(page, 'Download Signal').click()
    await files.locator('.setting', { hasText: 'Signal' }).getByText('Downloaded', { exact: true }).waitFor()
    await button(page, 'Download Orbit').click()
    await button(page, 'Cancel the Orbit download').waitFor()
    // The download can still be on its way to the list.
    gone = true
    for (const release of held) await release()
    await files.getByRole('alert').filter({ hasText: 'did not finish' }).waitFor()
    assert.equal(await button(page, 'Download Signal').count(), 0, 'the first one is still known')
    await page.unroute('**/cores.json')
    // Another window finishes what failed here.
    const helper = await page.context().newPage()
    await helper.goto(base)
    await toDownloads(helper)
    await button(helper, 'Download Orbit').click()
    await button(helper, 'Download Orbit').waitFor({ state: 'detached' })
    await files.locator('.setting', { hasText: 'Orbit' }).getByText('Downloaded', { exact: true }).waitFor()
    assert.equal(await files.getByRole('alert').count(), 0, 'no mistake beside a complete game')
    await helper.close()
    await page.reload()
    await toDownloads(page)
    await files.locator('.setting', { hasText: 'Signal' }).getByText('Downloaded', { exact: true }).waitFor()
    const other = await page.context().newPage()
    await other.goto(base)
    await toDownloads(other)
    await button(other, 'Clear game files').click()
    await button(other, 'Clear all?').click()
    await button(other, 'Download Signal').waitFor()
    await button(page, 'Download Signal').waitFor()
  },

  /** A friend can fetch the game while waiting. Nothing is fetched for them, whatever the host picks. */
  async waiting({ base, open, create }) {
    const host = await create('Bram')
    const link = await host.getByLabel('Invite link').inputValue()
    const page = await open('Lotte')
    const asked: string[] = []
    page.on('request', request => { if (request.url().includes('/files/')) asked.push(request.url()) })
    let mode: 'fail' | 'stall' | 'pass' = 'stall'
    const held: (() => Promise<void>)[] = []
    await page.route('**/files/**', route => mode === 'fail' ? route.abort() : mode === 'pass' ? route.continue() : void held.push(() => route.continue()))
    await page.goto(link)
    await button(page, 'Join party').click()
    await heading(page, /'s party$/).waitFor()
    const start = page.locator('.stage').getByRole('button', { name: /^Download now · .+ MB$/ })
    await start.waitFor()
    await chooseMap(host, 'Double', 1)
    await page.locator('.stage .tag', { hasText: 'Orbit' }).waitFor()
    await chooseMap(host, 'Relay')
    await page.locator('.stage .tag', { hasText: 'Signal' }).waitFor()
    await start.waitFor()
    assert.deepEqual(asked, [], 'an invitation and a choice of the host fetch nothing')

    // Settings shows the same download. When the host goes on with another map, only the game itself still comes.
    await start.click()
    await button(page, 'Cancel the Signal download').waitFor()
    await toDownloads(page)
    await button(page, 'Cancel the Signal download').waitFor()
    await toPage(page, 'party')
    await button(page, 'Cancel the Signal download').waitFor()
    await chooseMap(host, 'Double')
    await page.locator('.ahead').getByText('Signal', { exact: true }).waitFor()
    await button(page, 'Cancel the Signal download').waitFor()
    // It ends with another game, and nothing comes for that one.
    await chooseMap(host, 'Double', 1)
    await page.locator('.stage .tag', { hasText: 'Orbit' }).waitFor()
    await start.waitFor()
    assert.equal(await page.locator('.ahead').getByRole('alert').count(), 0, 'nobody made a mistake')
    await chooseMap(host, 'Relay')
    await page.locator('.stage .tag', { hasText: 'Signal' }).waitFor()
    await start.click()
    await button(page, 'Cancel the Signal download').waitFor()
    await chooseMap(host, 'Double')
    await page.locator('.ahead').getByText('Signal', { exact: true }).waitFor()
    // Also when the player leaves.
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await toDownloads(page)
    await button(page, 'Download Signal').waitFor()
    assert.equal(await page.getByRole('region', { name: 'Downloads' }).getByRole('alert').count(), 0)

    // One that began in Settings goes on for its own game.
    await page.goto('about:blank')
    await page.goto(link)
    await button(page, 'Join party').click()
    await heading(page, /'s party$/).waitFor()
    await toDownloads(page)
    await button(page, 'Download Signal').click()
    await toPage(page, 'party')
    await chooseMap(host, 'Double', 1)
    await page.locator('.stage .tag', { hasText: 'Orbit' }).waitFor()
    await page.locator('.ahead').getByText('Signal', { exact: true }).waitFor()
    assert.equal(await start.count(), 0)
    await toDownloads(page)
    await button(page, 'Cancel the Signal download').waitFor()
    await toPage(page, 'party')
    await button(page, 'Cancel the Signal download').click()
    await start.waitFor()
    assert.equal(await page.locator('.ahead').getByRole('alert').count(), 0, 'a cancelled download is not a mistake')

    mode = 'fail'
    await start.click()
    await page.locator('.ahead').getByRole('alert').filter({ hasText: 'did not finish' }).waitFor()
    mode = 'pass'
    await button(page, 'Try again: Orbit').press('Enter')
    await page.locator('.ahead').waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H2', 'the keyboard stays with the map')
    await toDownloads(page)
    await page.getByRole('region', { name: 'Downloads' }).locator('.setting', { hasText: 'Orbit' }).getByText('Downloaded', { exact: true }).waitFor()
    await toPage(page, 'party')
    await page.waitForTimeout(300)
    assert.equal(await page.locator('.ahead').count(), 0, 'gone once the game and this map are here')
    // Another map of the same game needs only its own files. Then the launch needs none at all.
    const whole = asked.length
    await chooseMap(host, 'Relay', 1)
    await page.locator('.stage h2', { hasText: 'Relay' }).waitFor()
    asked.length = 0
    await start.click()
    await page.locator('.ahead').waitFor({ state: 'detached' })
    assert.ok(asked.length > 0 && asked.length < whole, 'only what is missing')
    asked.length = 0
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(page)])
    assert.deepEqual(asked, [], 'the launch has everything')
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await heading(page, /'s party$/).waitFor()
    await chooseMap(host, 'Double', 1)
    await page.locator('.stage h2', { hasText: 'Double' }).waitFor()
    await page.waitForTimeout(300)
    assert.equal(await page.locator('.ahead').count(), 0, 'the first map is still known')

    // The game goes on and arrives after the host chose another map. That map then takes one more press.
    // Both sample games have the same maps, so begin with nothing.
    await toDownloads(page)
    await button(page, 'Clear game files').click()
    await button(page, 'Clear all?').click()
    await button(page, 'Download Signal').waitFor()
    await toPage(page, 'party')
    await chooseMap(host, 'Relay')
    mode = 'stall'
    held.length = 0
    await start.click()
    await button(page, 'Cancel the Signal download').waitFor()
    await chooseMap(host, 'Double')
    await page.locator('.ahead').getByText('Signal', { exact: true }).waitFor()
    // A press on Cancel that ends after the download did not ask for the new map.
    await button(page, 'Cancel the Signal download').focus()
    await page.keyboard.down('Space')
    mode = 'pass'
    for (const release of held) await release().catch(() => {})
    await start.waitFor()
    assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /^Download now/, 'the keyboard keeps its place')
    asked.length = 0
    await page.keyboard.down('Space') // A held key repeats, now on the other button.
    await page.keyboard.up('Space')
    await page.waitForTimeout(300)
    assert.deepEqual(asked, [])
    await start.waitFor()
    // Without the list of files, an emptied store still means that nothing is here.
    await start.click()
    await page.locator('.ahead').waitFor({ state: 'detached' })
    await page.route('**/package.json', route => route.abort())
    const helper = await page.context().newPage()
    await helper.goto(base)
    await toDownloads(helper)
    await button(helper, 'Clear game files').click()
    await button(helper, 'Clear all?').click()
    await start.waitFor()
    await helper.close()
    await page.unroute('**/package.json')

    // A launch while the same game is on its way still starts for both.
    await chooseMap(host, 'Relay')
    mode = 'stall'
    held.length = 0
    await start.click()
    await button(page, 'Cancel the Signal download').waitFor()
    await button(host, 'Launch').click()
    await page.locator('.loading').waitFor()
    mode = 'pass'
    for (const release of held) await release()
    await Promise.all([playing(host), playing(page)])
  },

  /** A browser that saves nothing says so where the player is, and never claims otherwise. */
  async unsaved({ base, create }) {
    const page = await create('Roos')
    await button(page, 'Launch').click()
    await playing(page)
    const refuse = refusing(page)
    await refuse('setItem', true)
    await page.setViewportSize({ width: 640, height: 240 })
    await button(page, 'Preferences').click()
    const volume = page.getByRole('spinbutton', { name: 'Volume' })
    await volume.press('ArrowUp')
    const notice = page.getByRole('alert').filter({ hasText: 'Nothing can be saved' })
    await notice.waitFor()
    const moved = await volume.evaluate(field => {
      let scroller = field.parentElement!
      while (!/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement!
      scroller.scrollTop = 1000
      return scroller.scrollTop
    })
    assert.ok(moved > 0, 'the fields scroll here')
    const { y, height } = (await notice.boundingBox())!
    assert.ok(y >= 0 && y + height <= 240, 'the notice stays in view')
    // A later refusal is news again once something was saved in between.
    await button(page, 'Dismiss').press('Enter')
    await notice.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.sheet')), true, 'the keyboard stays in the sheet')
    await volume.press('ArrowUp')
    await page.waitForTimeout(100)
    assert.equal(await notice.count(), 0, 'said once')
    await refuse('setItem', false)
    await volume.press('ArrowUp')
    await refuse('setItem', true)
    await volume.press('ArrowUp')
    await notice.waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.sheet').waitFor({ state: 'detached' })
    await page.setViewportSize({ width: 1280, height: 800 })
    // One question at a time.
    await button(page, 'End match').click()
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').waitFor()
    assert.equal(await button(page, 'End match').count(), 1, 'the other question is withdrawn at once')
    for (let tap = 0; tap < 3; tap++) await game(page).getByText('Tap').click()
    await button(page, 'Rematch').waitFor()
    await notice.waitFor()
    await button(page, 'Dismiss').click()
    await notice.waitFor({ state: 'detached' })
    await button(page, 'History').click()
    assert.equal(await page.locator('.rounds li').count(), 0)
    const record = page.getByRole('switch', { name: 'Keep a history' })
    await record.click()
    await page.getByRole('alert').filter({ hasText: 'stays off until you close' }).waitFor()
    assert.equal(await record.isChecked(), false)
    await refuse('removeItem', true)
    await record.click()
    await page.getByRole('alert').filter({ hasText: 'could not be switched on' }).waitFor()
    assert.equal(await record.isChecked(), false, 'the switch agrees with the message')
    const other = await page.context().newPage()
    await other.goto(base)
    await other.evaluate(() => localStorage.clear())
    await page.waitForTimeout(300)
    assert.equal(await record.isChecked(), false, 'an unsaved choice still holds here')
  },

  /** On a computer with several networks the host picks the one the friends are on. */
  async networks({ base, create }) {
    const context = await newContext()
    if (engine === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await context.addInitScript('globalThis.__name = value => value')
    await context.addInitScript(() => {
      const listeners: ((state: unknown) => void)[] = []
      Object.assign(window, { tell: (state: unknown) => listeners.forEach(listener => listener(state)), gamelobby: {
        platform: 'win32', version: 'test', sharing: async () => ({ on: false, addresses: [], port: null, error: null }),
        onSharing(listener: (state: unknown) => void) { listeners.push(listener); return () => {} },
        setTheme() {}, setBar() {}, setPlaying() {}, leaveHost: async () => {},
        // Answers at once, unless the test holds it.
        copy: (text: string) => new Promise<void>((done, fail) => {
          Object.assign(window, { asked: text, done, fail })
          if (!('hold' in window)) done()
        }),
        resolveInvite: async (text: string) => ({ ok: true, socketUrl: location.origin.replace('http', 'ws') + '/ws', code: text.slice(-8) })
      } })
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failed = true; console.error('FAIL  networks', error.message) })
    await page.goto(base)
    await enterName(page, 'Noor')
    // The app holds the games, so there is nothing to download or to keep.
    await (await openGame(page, 'Signal')).getByText(/^Included, /).waitFor()
    assert.equal(await page.getByRole('button', { name: /^(Installed|Download)/ }).count(), 0)
    await createParty(page, 'Signal')
    await heading(page, 'Your party').waitFor()
    await button(page, 'Change game or map').click()
    await page.getByRole('region', { name: 'Map details' }).getByText('1 to 8 players').waitFor()
    assert.equal(await page.getByText(/\d MB/).count(), 0)
    await button(page, 'Cancel').click()
    const home = { address: '192.168.1.20', name: 'Wi-Fi', kind: 'network', subnet: '192.168.1.0/24' }
    const cable = { address: '10.0.0.5', name: 'Ethernet', kind: 'network', subnet: '10.0.0.0/24' }
    const tunnel = { address: '100.101.102.103', name: 'wg0', kind: 'vpn', subnet: '100.101.102.103/32' }
    const tell = (...networks: (typeof home)[]) => page.evaluate(state => (window as unknown as { tell(state: object): void }).tell(state),
      { on: true, addresses: networks.map(network => network.address), port: 4200, error: null, ...networks.length > 1 && { networks } })
    const link = page.getByLabel('Invite link'), list = page.getByRole('combobox', { name: 'Network for link', exact: true })
    const leads = (address: string) => page.waitForFunction(start => document.querySelector<HTMLInputElement>('.invite input[readonly]')?.value.startsWith(start), `http://${address}:4200/#join=`)
    await tell(home)
    await leads(home.address)
    assert.equal(await list.count(), 0, 'one network leaves nothing to choose')
    await tell(home, cable, tunnel)
    assert.deepEqual(await list.locator('option').allTextContents(), ['Wi-Fi, 192.168.1.20', 'Ethernet, 10.0.0.5', 'wg0 (VPN or tunnel), 100.101.102.103'])
    await leads(home.address)
    // In a very low window the button for the link ends up at the edge of the page. The line around its focus still shows on all sides.
    // Safari lays its scroll bar over that edge for a while.
    if (engine === 'webkit') await page.addStyleTag({ content: '.content { scrollbar-width: none }' })
    const usual = page.viewportSize()!
    for (const width of [640, 520, 861]) {
      await page.setViewportSize({ width, height: 240 })
      await button(page, 'Invite').press('Enter')
      const copy = page.locator('.invite .copy')
      await copy.and(page.locator(':focus')).waitFor()
      assert.ok(await inView(copy), `Copy link shows at ${width} x 240`)
      const [above, below] = await copy.evaluate(node => {
        const box = node.getBoundingClientRect(), content = node.closest('.content')!, top = content.getBoundingClientRect().top + content.clientTop
        return [box.top - top, top + content.clientHeight - box.bottom]
      })
      assert.ok(above! >= 4 && below! >= 4, `the line around Copy link shows at ${width} x 240, ${above} px above and ${below} px below`)
    }
    await page.setViewportSize(usual)
    await button(page, 'Copy link').click()
    await button(page, 'Copied').waitFor()
    assert.equal(await page.evaluate(() => (window as unknown as { asked: string }).asked), await link.inputValue())
    await list.selectOption(cable.subnet)
    await leads(cable.address)
    await button(page, 'Copy link').waitFor({ timeout: 1000 })
    // Back within the time "Copied" stays: it was about an earlier press, not about this link now.
    await list.selectOption(home.subnet)
    await leads(home.address)
    assert.equal(await button(page, 'Copied').count(), 0)
    // The link changes while the copy is under way. Neither answer may say or do anything afterwards.
    await page.evaluate("window.hold = true; window.fallbacks = 0; document.execCommand = () => { fallbacks++; return false }")
    for (const answer of ['done()', 'fail(new Error())']) {
      await button(page, 'Copy link').click()
      await list.selectOption(cable.subnet)
      await leads(cable.address)
      await page.evaluate(answer)
      await page.waitForTimeout(100)
      assert.equal(await button(page, 'Copied').count(), 0)
      assert.equal(await page.getByText('Link selected.').count(), 0)
      await list.selectOption(home.subnet)
      await leads(home.address)
    }
    assert.equal(await page.evaluate('fallbacks'), 0, 'a late refusal does not copy the next link')
    await button(page, 'Copy link').click()
    await page.evaluate('fail(new Error())')
    await page.getByText('Link selected.').waitFor()
    await list.selectOption(cable.subnet)
    await page.getByText('Link selected.').waitFor({ state: 'detached' })
    await page.evaluate('delete window.hold')
    // The same network under a new address is still the choice.
    await tell(home, { ...cable, address: '10.0.0.77' }, tunnel)
    await leads('10.0.0.77')
    await tell(home, cable, tunnel)
    await leads(cable.address)
    // The chosen network goes away and comes back.
    await button(page, 'Copy link').click()
    await button(page, 'Copied').waitFor()
    await tell(home, tunnel)
    await leads(home.address)
    await button(page, 'Copy link').waitFor({ timeout: 1000 })
    assert.equal(await list.inputValue(), home.subnet)
    await tell(tunnel)
    await leads(tunnel.address)
    await tell(home, cable)
    await leads(cable.address)
    assert.equal(await list.inputValue(), cable.subnet)
    // Sharing again and another party both begin with the default.
    await page.evaluate(() => (window as unknown as { tell(state: object): void }).tell({ on: false, addresses: [], port: null, error: null }))
    await list.waitFor({ state: 'detached' })
    await tell(home, cable)
    await leads(home.address)
    await list.selectOption(cable.subnet)
    await leads(cable.address)
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await createParty(page, 'Signal')
    await leads(home.address)
    assert.equal(await list.inputValue(), home.subnet)
    // In a friend's party the link is theirs, whatever this computer shares.
    const friend = await create('Morgan')
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await pasteInvitation(page, 'http://192.168.7.7:4200/' + await friend.evaluate(() => location.hash))
    await button(page, 'Join').click()
    await heading(page, "Morgan's party").waitFor()
    await leads('192.168.7.7')
    assert.equal(await list.count(), 0)
  },

  async builds({ base }) {
    const friend = await serve(4, 'other')
    try {
      await joinOtherBuild(base, friend)
    } finally {
      await friend.close()
    }
  },

  /** Friends who come during a round get in when it is over. They can look around or stop waiting,
   *  and learn that the party filled up or left. */
  async late({ base, create }) {
    const runs = 'A round is in progress. We’ll try again when it ends.'
    const host = await create('Pim')
    const link = await host.getByLabel('Invite link').inputValue()
    const launch = async () => {
      await host.getByRole('button', { name: /^(Launch|Rematch)$/ }).click()
      await playing(host)
    }
    const finish = async () => {
      await button(host, 'End match').click()
      await button(host, 'End for everyone?').click()
      await heading(host, 'Your party').waitFor()
    }
    const row = (name: string) => host.locator('.members .name', { hasText: name })
    const place = (page: Page) => page.evaluate(() => document.activeElement?.matches(':disabled') ? 'off' : document.activeElement?.textContent)
    await launch()

    const zoe = await visit('Zoë', link), kai = await visit('Kai', link)
    for (const page of [zoe, kai]) {
      await button(page, 'Join party').press('Enter')
      await page.getByRole('status').filter({ hasText: runs }).waitFor()
      assert.equal(await place(page), 'You are invited', 'the keyboard has a place while the button is off')
      await page.locator('.status').getByText('Waiting to join').waitFor()
      assert.equal(await button(page, 'Waiting').isDisabled(), true)
      assert.equal(await page.getByRole('alert').count(), 0)
    }
    // The desktop app takes a pasted link. It stands on its own files, so this page plays its part.
    const context = await newContext()
    await context.addInitScript('globalThis.__name = value => value')
    await context.addInitScript(() => {
      const left = { count: 0 }
      const main = Object.assign(window, { left, asked: 0, hold: null as Promise<void> | null })
      Object.assign(window, { gamelobby: {
        platform: 'win32', version: 'test', sharing: async () => ({ on: false, addresses: [], port: null, error: null }), onSharing: () => () => {},
        setTheme() {}, setBar() {}, setPlaying() {}, leaveHost: async () => { left.count++ },
        async resolveInvite(text: string) {
          main.asked++
          await main.hold
          return { ok: true, socketUrl: location.origin.replace('http', 'ws') + '/ws', code: text.slice(-8) }
        }
      } })
    })
    const app = await context.newPage()
    app.setDefaultTimeout(8000)
    app.on('pageerror', error => { failed = true; console.error('FAIL  late', error.message) })
    await app.goto(base)
    await enterName(app, 'Noor')
    // Another name for the same address, so the app treats it as a friend's computer.
    const elsewhere = link.replace('127.0.0.1', 'localhost')
    assert.notEqual(elsewhere, link)
    await pasteInvitation(app, elsewhere)
    await button(app, 'Join').click()
    await app.getByRole('status').filter({ hasText: runs }).waitFor()

    // The notice stays put while the page asks again.
    await zoe.evaluate(() => {
      const seen = Object.assign(window, { changes: 0 })
      new MutationObserver(list => {
        // An empty text that stays empty is no change.
        seen.changes += list.filter(({ type, target, oldValue }) => type === 'childList' || oldValue !== target.nodeValue).length
      }).observe(document.body, { childList: true, subtree: true, characterDataOldValue: true })
    })
    await button(zoe, 'Watch').focus()
    await zoe.waitForTimeout(4500)
    assert.equal(await zoe.evaluate(() => (window as unknown as { changes: number }).changes), 0, 'nothing flickers or repeats itself')
    assert.equal(await place(zoe), 'Watch', 'the button keeps the keyboard while the page asks again')
    // Another name needs another press on Join. Another page does not end the wait.
    await enterName(zoe, 'Zoët')
    await button(zoe, 'Join party').waitFor()
    assert.equal(await zoe.getByText(runs).count(), 0)
    await zoe.waitForTimeout(2500)
    await zoe.locator('.status').getByText('Not in a party').waitFor()
    const full = 'Zoë van de Overkant West'
    await enterName(zoe, full)
    await zoe.getByLabel('Your name').press('Enter')
    await zoe.getByRole('status').filter({ hasText: runs }).waitFor()
    // A letter that no longer fits changes no name.
    await zoe.getByLabel('Your name').press('End')
    await zoe.getByLabel('Your name').press('x')
    assert.equal(await zoe.getByLabel('Your name').inputValue(), full)
    await compose(zoe.getByLabel('Your name'), full.slice(0, 5) + 'にほ' + full.slice(5), 7, false)
    await compose(zoe.getByLabel('Your name'), full.slice(0, 5) + '日本' + full.slice(5), 7, true)
    assert.equal(await zoe.getByLabel('Your name').inputValue(), full)
    await zoe.getByRole('status').filter({ hasText: runs }).waitFor()
    await button(app, 'History').click()
    await heading(app, 'History').waitFor()
    await toPage(app, 'party')
    await app.getByRole('status').filter({ hasText: runs }).waitFor()
    assert.equal(await app.getByLabel('Join a friend').inputValue(), elsewhere, 'the link is still there')
    await button(app, 'History').click()
    await button(kai, 'Not now').press('Enter')
    await heading(kai, 'Games').waitFor()
    assert.equal(await place(kai), 'Games')
    // Back to the first page says no as well.
    await kai.evaluate(hash => { location.hash = hash }, new URL(link).hash)
    await button(kai, 'Join party').click()
    await kai.getByRole('status').filter({ hasText: runs }).waitFor()
    await kai.goBack()
    await heading(kai, 'Games').waitFor()
    await kai.locator('.status').getByText('Not in a party').waitFor()

    await finish()
    for (const page of [zoe, app]) await heading(page, "Pim's party").waitFor()
    await Promise.all([row(full).waitFor(), row('Noor').waitFor()])
    await host.waitForTimeout(2500)
    assert.equal(await host.locator('.members .name').count(), 3, 'whoever stopped waiting stays out, and nobody joins twice')
    assert.equal(await heading(kai, 'Games').count(), 1)

    // Stop waiting, also while the app is asking again.
    await button(app, 'Leave').click()
    await button(app, 'Leave the party?').click()
    await row('Noor').waitFor({ state: 'detached' })
    await launch()
    await pasteInvitation(app, elsewhere)
    await button(app, 'Join').click()
    const left = () => app.evaluate(() => (window as unknown as { left: { count: number } }).left.count)
    /** Gives the number of checks so far, also one that is held. */
    const hold = () => app.evaluate(() => {
      const main = window as unknown as { asked: number; hold: Promise<void> | null; release(): void }
      main.hold = new Promise(done => { main.release = () => { main.hold = null; done() } })
      return main.asked
    })
    const release = () => app.evaluate(() => (window as unknown as { release(): void }).release())
    await app.getByRole('status').filter({ hasText: runs }).waitFor()
    const asked = await hold()
    await app.waitForFunction(asked => (window as unknown as { asked: number }).asked > asked, asked)
    const before = await left()
    await button(app, 'Stop waiting').click()
    assert.equal(await app.evaluate(() => document.activeElement?.id), 'invitation')
    assert.equal(await left(), before + 1, 'the app lets go of the other computer')
    await release()
    await app.waitForTimeout(2500)
    await app.locator('.status').getByText('Not in a party').waitFor()
    assert.equal(await left(), before + 1, 'and asks no more')
    // The first letter of another name in Settings ends the wait too.
    await button(app, 'Join').click()
    await app.getByRole('status').filter({ hasText: runs }).waitFor()
    await button(app, 'Settings').click()
    await enterName(app, 'Noortje')
    await app.locator('.status').getByText('Not in a party').waitFor()
    await toPage(app, 'party')

    // Others take the last places while this friend waits. The press on Join is used up then.
    await button(app, 'Join').click()
    await app.getByRole('status').filter({ hasText: runs }).waitFor()
    await hold()
    await finish()
    const { revision } = await (await fetch(new URL('catalog.json', base))).json() as { revision: string }
    proceed()
    const others = await Promise.all(Array.from({ length: partyLimit - 2 }, async (_, i) => {
      const socket = new WebSocket(base.replace('http', 'ws') + 'ws?revision=' + revision)
      await once(socket, 'open')
      socket.send(JSON.stringify({ type: 'join', name: 'Other ' + i, code: link.slice(-8) }))
      return socket
    }))
    await row('Other ' + (partyLimit - 3)).waitFor()
    await button(app, 'History').click()
    await host.waitForFunction(limit => document.querySelectorAll('.members .name').length === limit, partyLimit)
    await release()
    await app.getByRole('alert').filter({ hasText: 'This party is full.' }).waitFor()
    assert.equal(await app.getByLabel('Join a friend').inputValue(), elsewhere)
    assert.equal(await button(app, 'Join').isEnabled(), true)
    for (const socket of others) socket.send('{"type":"leave"}')
    await host.waitForFunction(() => document.querySelectorAll('.members .name').length === 2)
    await app.waitForTimeout(2500)
    await app.locator('.status').getByText('Not in a party').waitFor()

    // The party is gone before the round ends.
    await launch()
    await button(app, 'Join').click()
    await app.getByRole('status').filter({ hasText: runs }).waitFor()
    for (const page of [zoe, host]) await page.context().close()
    await app.getByRole('alert').filter({ hasText: 'This party is no longer there.' }).waitFor({ timeout: 40_000 })
    assert.equal(await app.getByText(runs).count(), 0)
    assert.equal(await button(app, 'Join').isEnabled(), true)
  },

  /** The arrow keys reach every value of a range and stop at its ends. What the friend sees went through the server. */
  async ranges() {
    const { create, close } = await serve(4, 'sizes')
    try {
      const host = await create('Pim', 'Trio'), guest = await invite(host, 'Zoë')
      for (const [name, values] of [
        ['Depth', Array.from({ length: 11 }, (_, n) => Number((1000000 + n / 1000).toFixed(3)))],
        ['Grain', Array.from({ length: 10 }, (_, n) => Number(`${n + 1}e-7`))]
      ] as const) {
        const field = host.getByRole('spinbutton', { name })
        const shows = async (value: number) => {
          await guest.locator('.setting', { hasText: name }).getByText(String(value), { exact: true }).waitFor()
          await field.and(host.locator(`[aria-valuenow="${value}"]`)).waitFor()
          assert.equal(await field.inputValue(), String(value))
        }
        await shows(values[0]!)
        await field.focus()
        for (const value of values.slice(1)) { await field.press('ArrowUp'); await shows(value) }
        await field.press('ArrowUp')
        await shows(values.at(-1)!)
        for (const value of values.slice(0, -1).reverse()) { await field.press('ArrowDown'); await shows(value) }
        await field.press('ArrowDown')
        await field.press('Tab')
        await shows(values[0]!)
        await field.fill(String(values[4]! + (values[5]! - values[4]!) * 0.7))
        await field.press('Enter')
        await shows(values[5]!)
        await field.fill('0')
        await field.press('Tab')
        await shows(values[0]!)
      }
    } finally {
      await close()
    }
  },

  /** Another game opens on a map that everyone in the party can play. Planning for more friends stays possible. */
  async sizes() {
    const { create, close } = await serve(4, 'sizes')
    try {
      const host = await create('Pim')
      // Whoever only organizes can give up the place before anybody is there.
      await button(host, 'Sit out').click()
      await host.locator('.apart').getByText('Pim').waitFor()
      await button(host, 'Join round').click()
      const guests = [await invite(host, 'Zoë'), await invite(host, 'Kai')]
      const card = (name: string) => host.locator('.game', { hasText: name })
      const games = () => toPage(host, 'games')
      const on = (name: string) => Promise.all([host, ...guests].map(page => page.locator('.stage h2', { hasText: name }).waitFor()))
      const maps = async (page = host) => {
        await openGame(page, 'Trio')
        await page.getByRole('list', { name: 'Maps in Trio' }).waitFor()
      }
      const choose = async (name: string) => { await (await openGame(host, name)).getByRole('button', { name: /^(Play next|Back to your party)$/ }).click() }
      const map = (name: string) => host.locator('.map', { hasText: name })

      await games()
      await card('Trio').getByText('2 to 4 players', { exact: true }).waitFor()
      await choose('Trio')
      await on('Circle')
      // Its card leads back too.
      await games()
      await card('Trio').getByRole('button', { name: 'Back to your party' }).click()
      assert.equal(await button(host, 'Launch').isEnabled(), true)

      // The host can choose Pair. Its button explains the effect, also to a screen reader.
      await maps()
      assert.equal(await button(map('Pair'), 'Play Pair next').evaluate(node => document.getElementById(node.getAttribute('aria-describedby')!)?.textContent),
        '2 players, Individual Some friends will sit out')
      assert.deepEqual(await host.locator('.map .mistake').allTextContents(), ['Some friends will sit out'])
      await button(map('Pair'), 'Play Pair next').click()
      await on('Pair')
      await host.locator('.board header').getByText('2 of 2').waitFor()
      await host.locator('.apart').getByText('Kai').waitFor()
      assert.equal(await button(host, 'Launch').isEnabled(), true)
      await guests[1]!.getByText('All places are taken. You are waiting for one.').waitFor()
      // The organizer can give up a place, run the round and bring everyone back. The place is for the friend who waits.
      await button(host, 'Sit out').click()
      await host.locator('.apart').getByText('Pim').waitFor()
      await button(host, 'Launch').click()
      await Promise.all(guests.map(playing))
      await host.getByText('A round is running. You are sitting out.').waitFor()
      assert.equal(await host.locator('iframe').count(), 0)
      assert.equal(await host.evaluate(() => document.activeElement?.tagName), 'H1')
      assert.equal(await host.locator('.board .open').count(), 0)
      // The library stays available while waiting. What somebody picks there comes after this round.
      await maps()
      await button(map('Square'), 'Play Square next').click()
      await map('Square').getByText('In the queue').waitFor()
      await toPage(host, 'settings')
      await host.getByLabel('Your name').fill('Pim II')
      await host.getByLabel('Your name').press('Enter')
      await toPart(host, 'Game settings', 'Trio')
      await host.locator('#trio-player-badge').selectOption('mint')
      await toPage(host, 'party')
      await host.locator('.members').getByText('Pim', { exact: true }).waitFor()
      await button(host, 'Remove Square from the queue').click()
      assert.equal(await host.getByRole('alert').count(), 0)
      await button(host, 'End match').click()
      await button(host, 'End for everyone?').click()
      await on('Pair')
      await guests[0]!.locator('.board .name', { hasText: 'Pim II' }).waitFor()
      assert.equal(await host.evaluate(() => document.activeElement?.tagName), 'H1')
      assert.equal(await host.getByRole('alert').count(), 0)
      await button(guests[1]!, 'Sit out').click()
      await button(host, 'Join round').click()
      await host.locator('.apart').getByText('Kai').waitFor()
      // The guests can pick too, so they see the same.
      await maps(guests[0])
      await guests[0]!.locator('.map', { hasText: 'Pair' }).waitFor()
      assert.deepEqual(await guests[0]!.locator('.map .mistake').allTextContents(), ['Some friends will sit out'])
      await toPage(guests[0]!, 'party')
      await choose('Trio')
      await on('Circle')
      // Kai explicitly sat out of Pair. The new map makes another seat available.
      await button(guests[1]!, 'Join round').click()
      await host.locator('.board header').getByText('3 of 3').waitFor()

      // A map for four, chosen ahead of a fourth friend, stays with its settings.
      await maps()
      await button(map('Square'), 'Play Square next').click()
      await on('Square')
      await host.getByText('Needs 1 more player.').waitFor()
      const target = host.getByRole('spinbutton', { name: 'Target' })
      await target.fill('5')
      await target.press('Enter')
      await guests[0]!.locator('.setting', { hasText: 'Target' }).getByText('5', { exact: true }).waitFor()
      await choose('Trio')
      await on('Square')
      assert.equal(await target.inputValue(), '5')

      await choose('Signal')
      await on('Relay')
      await choose('Trio')
      await on('Circle')
      await button(host, 'Launch').click()
      await Promise.all([host, ...guests].map(playing))
      assert.equal(JSON.parse((await game(host).locator('body').getAttribute('data-player'))!).badge, 'mint')
    } finally {
      await close()
    }
  },

  /** A friend without a place waits for the next larger map, or stays out until they want to play again. */
  async overflow() {
    const { create, close } = await serve(4, 'sizes')
    try {
      const host = await create('Pim', 'Trio'), guest = await invite(host, 'Zoë'), third = await invite(host, 'Kai'), { press, place, reach } = keyboard(third)
      const members = host.locator('.members li', { hasText: 'Kai' }), says = (text: string) => third.locator('.launch').getByText(text, { exact: true }).waitFor()
      const play = async () => {
        await button(host, /^(Launch|Rematch)$/).click()
        await Promise.all([host, guest].map(playing))
      }
      async function win() {
        const points = game(guest).getByText('Tap')
        for (let taps = 0; taps < 3; taps++) await points.click()
        await third.locator('.board h2', { hasText: 'Zoë wins' }).waitFor()
        await third.locator('.stage h2', { hasText: 'Circle' }).waitFor()
      }
      await third.setViewportSize({ width: 640, height: 360 })

      // Two play on Pair, and Circle has room for everyone after it.
      await openGame(host, 'Trio')
      await button(host, 'Add Circle to the queue').click()
      await toPage(host, 'party')
      await says('All places are taken. You are waiting for one.')
      await members.getByText('No place yet').waitFor()
      await host.locator('.apart', { hasText: 'Waiting for a place' }).getByText('Kai').waitFor()
      // A place that opens before the launch is for Kai, who can still leave it to somebody else.
      await reach('Sit out')
      await button(host, 'Sit out').click()
      await says('Waiting for Pim to launch.')
      assert.equal(await place(), 'Ready', 'the keyboard goes to what comes next')
      await button(third, 'Sit out').click()
      // Somebody else is faster. A key that was down for the place is no wish to wait for another one.
      await reach('Join round')
      await third.keyboard.down('Space')
      await button(host, 'Join round').click()
      await button(third, 'Wait for a place').waitFor()
      await third.keyboard.up('Space')
      await third.waitForTimeout(400)
      await says('You are sitting out.')
      assert.equal(await place(), 'Wait for a place')
      await press('Enter')
      await says('All places are taken. You are waiting for one.')
      await reach('Sit out')
      await press('Enter')
      await says('You are sitting out.')
      assert.equal(await place(), 'Wait for a place', 'the same key takes it back')
      await host.locator('.apart', { hasText: 'Sitting out' }).getByText('Kai').waitFor()
      await play()
      await says('A round is running. You are sitting out.')
      await win()
      // Circle has room, and only Kai decides. It stands beside the result of the last round.
      await members.getByText('Sitting out').waitFor()
      assert.equal(await third.getByRole('radio', { name: 'Last round' }).isChecked(), true)
      for (const [width, height] of [[1280, 800], [390, 844], [640, 360]] as const) {
        await third.setViewportSize({ width, height })
        assert.ok(await inView(button(third, 'Join round')), `in view at ${width} x ${height}`)
      }
      await reach('Join round')
      await press('Enter')
      await says('Waiting for Pim to launch.')
      assert.equal(await place(), 'Ready')
      await members.getByText('Sitting out').waitFor({ state: 'detached' })
      // Who was ready says so again after sitting out.
      await press('Enter')
      await button(third, 'Not ready').waitFor()
      await third.getByRole('radio', { name: 'Players' }).check()
      await button(third, 'Sit out').click()
      await reach('Join round')
      await press('Enter')
      await says('Waiting for Pim to launch.')
      assert.equal(await place(), 'Ready')
      await third.getByRole('radio', { name: 'Last round' }).check()

      // Whoever only waits plays as soon as a map has room, also after another thought during the round.
      await openGame(host, 'Trio')
      await button(host, 'Play Pair next').click()
      await says('All places are taken. You are waiting for one.')
      await play()
      await reach('Sit out')
      await press('Enter')
      await says('A round is running. You are sitting out.')
      assert.equal(await place(), 'Wait for a place')
      await press('Enter')
      await says('A round is running. You are waiting for a place.')
      await win()
      await says('Waiting for Pim to launch.')
      assert.equal(await button(third, 'Join round').count(), 0)
      assert.notEqual(await place(), '', 'the keyboard stays on the page')
      await button(host, 'Launch').click()
      await Promise.all([host, guest, third].map(playing))
    } finally {
      await close()
    }
  },

  /** The switch for friends elsewhere exists only with a relay, and only for whoever made the party. */
  async internet({ base }) {
    const context = await newContext()
    // The test runner wraps named functions in a helper the page does not have.
    await context.addInitScript('globalThis.__name = value => value')
    // Stands in for the desktop app. It keeps what it was asked and answers as the test says.
    await context.addInitScript(() => {
      const off = { operator: 'relay.example', state: 'off', error: null, links: [], until: null, guests: [] }
      const calls: unknown[] = []
      const listeners: ((state: unknown) => void)[] = []
      const relay = !new URLSearchParams(location.search).has('plain')
      Object.assign(window, { calls, tell: (patch: object) => listeners.forEach(listener => listener({ ...off, ...patch })), gamelobby: {
        platform: 'win32', version: 'test', sharing: async () => ({ on: false, addresses: [], port: null, error: null }), onSharing: () => () => {},
        setTheme() {}, setBar() {}, setPlaying() {}, leaveHost: async () => {},
        resolveInvite: async (text: string) => ({ ok: true, socketUrl: location.origin.replace('http', 'ws') + '/ws', code: text.slice(-8) }),
        ...relay && { internet: {
          state: async () => off, onChange(listener: (state: unknown) => void) { listeners.push(listener); return () => {} },
          async set(party: unknown) { calls.push(party) }, async renew() { calls.push('renew') },
          copyLink: async () => (window as unknown as { answer: string }).answer
        } }
      } })
    })
    const party = async (query = '') => {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      page.on('pageerror', error => { failed = true; console.error('FAIL  internet', error.message) })
      await page.goto(base + query)
      await enterName(page, 'Noor')
      await createParty(page, 'Signal')
      await heading(page, 'Your party').waitFor()
      return page
    }
    const plain = await party('?plain')
    assert.equal(await plain.getByText(/internet/i).count(), 0, 'no trace without a relay')

    const page = await party()
    const tell = (patch: object) => page.evaluate(patch => (window as unknown as { tell(patch: object): void }).tell(patch), patch)
    const calls = () => page.evaluate(() => (window as unknown as { calls: { code: string; playerId: string }[] }).calls)
    const toggle = page.getByRole('switch', { name: 'Invite over the internet' })
    await page.getByText('Its operator can see names, IP addresses and match data.').waitFor()
    const described = await toggle.getAttribute('aria-describedby')
    assert.match(await page.locator('#' + described).innerText(), /relay\.example.*IP addresses/)
    await toggle.click()
    const [asked] = await calls()
    assert.equal('#join=' + asked!.code, await page.evaluate(() => location.hash))
    assert.match(asked!.playerId, /^[a-f0-9-]{36}$/)
    await tell({ state: 'connecting' })
    await page.getByText('Connecting', { exact: true }).waitFor()
    assert.equal(await button(page, 'Copy one-use link').count(), 0)
    const [minute, two] = [60_000, 7_200_000]
    await tell({ state: 'on', until: Date.now() + two })
    await page.locator('.status').getByText('Hosting on this computer, open to the internet').waitFor()
    await page.evaluate(() => { (window as unknown as { answer: string }).answer = 'busy' })
    await button(page, 'Copy one-use link').click()
    await page.getByText('no room for another link').waitFor()
    await page.evaluate(() => { (window as unknown as { answer: string }).answer = 'copied' })
    await button(page, 'Copy one-use link').click()
    await button(page, 'Copied').waitFor()
    const self = asked!.playerId
    await tell({ state: 'on', until: Date.now() + two, links: [Date.now() + 10 * minute], guests: [self] })
    await page.getByText(/^One friend can join with this link until \d\d:\d\d\.$/).waitFor()
    await page.locator('.members .tags', { hasText: 'internet' }).waitFor()
    // Less than an hour might not be enough for the next round. Nothing is renewed unasked.
    const renew = button(page, 'Renew for two hours')
    assert.equal(await renew.count(), 0)
    await tell({ state: 'on', until: Date.now() + 20 * minute })
    await page.getByText(/Internet sharing ends at \d\d:\d\d\./).waitFor()
    assert.equal(await button(page, 'Launch').isEnabled(), true)
    assert.equal((await calls()).length, 1)
    await renew.press('Enter')
    assert.deepEqual((await calls()).slice(1), ['renew'])
    await tell({ state: 'on', until: Date.now() + two })
    await renew.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', 'the keyboard stays on the page')
    // A desktop app that joined somebody's party has nothing to open.
    const friend = await context.newPage()
    await friend.goto(base)
    await enterName(friend, 'Puk')
    // The app asks its shell only about another address than its own.
    await pasteInvitation(friend, (await page.evaluate(() => location.href)).replace('127.0.0.1', 'localhost'))
    await button(friend, 'Join').click()
    await heading(friend, "Noor's party").waitFor()
    assert.equal(await friend.getByText('Invite over the internet').count(), 0, 'only the one who made the party')
    // A window that only closes may keep its seat for a moment.
    await button(friend, 'Leave').click()
    await button(friend, 'Leave the party?').click()
    await heading(friend, 'Games').waitFor()
    await page.locator('.members .name', { hasText: 'Puk' }).waitFor({ state: 'detached' })
    await friend.close()
    // It ends during a round. The round goes on.
    await tell({ state: 'on', until: Date.now() + minute })
    await button(page, 'Launch').click()
    await playing(page)
    // The host can add time or end it without leaving the game.
    const before = (await calls()).length
    await button(page, 'Preferences').click()
    const sharing = page.getByRole('region', { name: 'Internet sharing' })
    await sharing.getByRole('button', { name: 'Renew for two hours' }).press('Enter')
    await tell({ state: 'on', until: Date.now() + two, guests: [self] })
    await sharing.getByRole('button', { name: 'Renew for two hours' }).waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'sheet')
    // Time that comes in while the player is on something else takes nothing away.
    await tell({ state: 'on', until: Date.now() + minute, guests: [self] })
    await sharing.getByRole('button', { name: 'Renew for two hours' }).waitFor()
    const stop = sharing.getByRole('button', { name: 'Stop internet sharing' })
    await stop.focus()
    await tell({ state: 'on', until: Date.now() + two, guests: [self] })
    await sharing.getByRole('button', { name: 'Renew for two hours' }).waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Stop internet sharing')
    await stop.click()
    assert.deepEqual((await calls()).slice(before), ['renew'], 'the first press only asks')
    await sharing.getByRole('button', { name: 'Disconnect 1 friend?' }).click()
    assert.deepEqual((await calls()).slice(before), ['renew', null])
    await tell({ state: 'off' })
    await sharing.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'sheet', 'the keyboard stays in the panel')
    await page.keyboard.press('Escape')
    await page.locator('.sheet').waitFor({ state: 'detached' })
    for (let tap = 0; tap < 3; tap++) await game(page).getByText('Tap').click()
    await button(page, 'Rematch').waitFor()
    assert.equal(await renew.count(), 0)
    await tell({ state: 'off', error: 'unreachable' })
    await page.getByRole('alert').filter({ hasText: 'No answer from relay.example.' }).waitFor()
    await tell({ state: 'off', error: 'expired' })
    await page.getByRole('alert').filter({ hasText: 'The time for sharing ran out.' }).waitFor()
    assert.equal(await toggle.isChecked(), false)
    // Leaving ends it, whatever else happens.
    await tell({ state: 'on', until: Date.now() + two })
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await heading(page, 'Games').waitFor()
    assert.equal((await calls()).at(-1), null)
  },

  /** A friend with a one-use link. The relay is a stand-in here, the party behind it is real. */
  async guest({ base, create }) {
    const host = await create('Jip')
    const code = (await host.evaluate(() => location.hash)).slice(-8)
    const { revision } = await (await fetch(base + 'catalog.json')).json()
    const secret = (letter: string) => letter.repeat(43)
    const relay = 'https://relay.example'
    const page = await (await newContext({ viewport: { width: 1280, height: 800 } })).newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failed = true; console.error('FAIL  guest', error.message) })
    let answer: object = { ok: false, reason: 'busy' }
    let admitted = false
    let expected = secret('c')
    let stopped = false
    let catalogue: Promise<void> | undefined
    let shell: Promise<void> | undefined
    let verdict: Promise<void> | undefined
    let broken = false
    let cancelled = false
    const sent: string[] = []
    const asked: string[] = []
    let line: WebSocketRoute | undefined
    // Every admission has a ticket and a key of its own, and a ticket works once.
    const issued: string[] = [], spent: string[] = []
    const grant = () => {
      const next = String(issued.length).padStart(42, '0')
      issued.push(next + 't')
      return { ok: true, code, revision, ticket: next + 't', key: next + 'k' }
    }
    await page.route(relay + '/**', async route => {
      const { pathname } = new URL(route.request().url())
      asked.push(pathname)
      if (pathname === '/admit') {
        assert.deepEqual(route.request().postDataJSON(), { invite: expected, revision })
        sent.push(expected)
        const reply = 'code' in answer ? grant() : answer
        await verdict
        admitted = 'code' in reply
        return route.fulfill({ json: reply }).catch(() => {}) // Its page may be gone.
      }
      if (pathname === '/catalog.json') await catalogue
      if (pathname === '/') await shell
      if (pathname === '/' && cancelled) return route.abort('aborted')
      if (pathname === '/' && broken) return route.fulfill({ status: 503, contentType: 'text/html', body: '<h1>Unavailable</h1>' })
      if (!admitted && !['/', '/app.js', '/app.css'].includes(pathname)) return route.fulfill({ status: 401, headers: { 'X-GameLobby-Relay': '1' } })
      const response = await fetch(base + pathname.slice(1))
      const headers = Object.fromEntries([...response.headers].filter(([name]) => !/^(content-(length|encoding)|date|connection|keep-alive)$/.test(name)))
      await route.fulfill({ status: response.status, headers: { ...headers, 'X-GameLobby-Relay': '1' }, body: Buffer.from(await response.arrayBuffer()) })
    })
    await page.routeWebSocket(/^wss:\/\/relay\.example\/guest/, socket => {
      line = socket
      if (stopped) return void socket.close({ code: 4004 })
      let room: WebSocket | undefined
      socket.onMessage(message => {
        if (room) return room.send(message)
        const { type, ticket } = JSON.parse(String(message))
        if (type !== 'ticket' || ticket !== issued.at(-1) || spent.includes(ticket)) {
          failed = true
          console.error('FAIL  guest', 'came back with an old ticket')
        }
        spent.push(ticket)
        room = new WebSocket(base.replace('http', 'ws') + 'ws?revision=' + revision)
        room.on('open', () => socket.send('{"type":"paired"}'))
        room.on('message', (data: Buffer, binary) => socket.send(binary ? data : String(data)))
        room.on('close', () => void socket.close())
      })
      socket.onClose(() => room?.close(1001))
    })

    // A link that lost a part replaces the one before it, and uses neither. Another kind of address means nothing here.
    await page.goto(relay + '/#guest=' + secret('b'))
    await heading(page, 'You are invited').waitFor()
    await page.evaluate(() => { location.hash = '#join=ABC' })
    await page.waitForFunction(() => !location.hash)
    await heading(page, 'You are invited').waitFor()
    await page.evaluate(() => { location.hash = '#guest=short' })
    await heading(page, 'Ask for a new link').waitFor()
    await page.getByRole('alert').filter({ hasText: 'This invitation is incomplete.' }).waitFor()
    assert.equal(await button(page, 'Join party').count(), 0)
    await page.goto('about:blank')
    assert.deepEqual(sent, [])
    asked.length = 0

    await page.goto(relay + '/#guest=' + secret('c'))
    await heading(page, 'You are invited').waitFor()
    assert.equal(page.url(), relay + '/', 'the secret leaves the address bar')
    await page.getByText('Connections go through relay.example. Its operator can see names, IP addresses and match data.').waitFor()
    assert.deepEqual(asked.filter(path => !['/', '/app.js', '/app.css', '/favicon.ico'].includes(path)), [], 'looking uses nothing')
    const active = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)
    assert.equal(await active(), 'player-name')
    assert.match(await page.locator('#' + await page.getByLabel('Your name').getAttribute('aria-describedby')).innerText(), /relay\.example.*IP addresses/)
    const join = button(page, 'Join party')
    await join.click()
    await page.getByText('Choose a name first.').waitFor()
    await enterName(page, 'Lot')
    await join.click()
    await page.getByRole('alert').filter({ hasText: 'busy right now' }).waitFor()

    // A round is running. The link stays good until there is a seat.
    answer = { ok: true, code, revision, ticket: secret('t'), key: secret('k') }
    await button(host, 'Launch').click()
    await playing(host)
    const waits = page.getByRole('status').filter({ hasText: 'A round is in progress. We’ll try again when it ends.' })
    const catalogs = () => asked.filter(path => path === '/catalog.json').length
    await join.press('Enter')
    await waits.waitFor()
    await page.locator('.status').getByText('Waiting to join').waitFor()
    assert.equal(await button(page, 'Waiting').isDisabled(), true)
    assert.equal(await active(), 'H1', 'the keyboard has a place while the button is off')
    await button(page, 'Stop waiting').press('Enter')
    assert.equal(await active(), 'player-name')
    const tries = sent.length
    await page.waitForTimeout(5500)
    assert.equal(sent.length, tries, 'nothing is asked after stopping')
    const lists = catalogs()
    await join.click()
    await waits.waitFor()
    for (let i = 0; i < 80 && spent.length < tries + 1; i++) await page.waitForTimeout(100)
    assert.deepEqual([sent.length, spent.length, catalogs()], [tries + 2, tries + 1, lists + 2], 'once more by itself, with everything new')
    // The relay may still hold the last try. That does not end the wait.
    const again = async (count: number) => { for (let i = 0; i < 100 && sent.length < count; i++) await page.waitForTimeout(100) }
    const welcome = answer
    answer = { ok: false, reason: 'busy' }
    await again(tries + 3)
    await page.waitForTimeout(200)
    assert.ok(await waits.isVisible())
    // Watching goes along with a try that is on its way. Another one beside it could cost the link.
    answer = welcome
    let decide!: () => void
    verdict = new Promise(done => { decide = done })
    await again(tries + 4)
    await button(page, 'Watch').click()
    await page.waitForTimeout(500)
    assert.equal(sent.length, tries + 4)
    decide()
    await page.getByText('Nobody can watch this game.').waitFor()
    assert.equal(sent.length, tries + 4)
    await button(host, 'End match').click()
    await button(host, 'End for everyone?').click()
    await heading(host, 'Your party').waitFor()
    await heading(page, "Jip's party").waitFor({ timeout: 15_000 })
    await host.locator('.members .name', { hasText: 'Lot' }).waitFor()
    assert.equal(await page.getByText('Invite', { exact: false }).count(), 0, 'a guest cannot pass the party on')
    await page.evaluate(() => { location.hash = '#join=AAAABBBB' })
    await page.waitForFunction(() => !location.hash)
    await heading(page, "Jip's party").waitFor()
    assert.equal(page.url(), relay + '/')
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(page)])
    for (let tap = 0; tap < 3; tap++) await game(page).getByText('Tap').click()
    await heading(page, 'You win').or(page.locator('.scores')).first().waitFor()

    // The guest has a game open beside the party, which could start one here.
    await page.setViewportSize({ width: 1920, height: 1032 })
    await toPage(page, 'games')
    await page.locator('.library .game h3 button').first().click()
    await button(page.locator('.documents'), 'Panel').click()
    await toPage(page, 'party')
    await page.locator('.documents .game-page').waitFor()
    await button(page.locator('.documents'), 'Panel').focus()

    // The host stops sharing. The guest learns why, the party goes on.
    void line!.close({ code: 4004 })
    await heading(page, 'Ask for a new link').waitFor()
    await page.getByRole('alert').filter({ hasText: 'stopped Internet sharing' }).waitFor()
    assert.equal(await join.count(), 0)
    assert.equal(await active(), 'H1')
    assert.equal(await page.locator('.documents').count() + await button(page, 'Create party').count(), 0, 'what the guest had open went with the party')
    await page.setViewportSize({ width: 1280, height: 800 })
    await heading(host, 'Your party').waitFor()
    // Without a link there is no lobby here, although the games may still load.
    await page.reload()
    await heading(page, 'Ask for a new link').waitFor()
    assert.equal(await button(page, 'Create party').count(), 0)
    const paste = (hash: string) => page.evaluate(hash => { location.hash = hash }, hash)
    const renewed = async (action: () => Promise<void>) => {
      await page.evaluate(() => { Object.assign(window, { before: true }) })
      await action()
      await page.waitForFunction(() => !('before' in window))
    }
    // Both pages show the same invitation, so wait for the new one.
    await renewed(() => paste('#guest=' + secret('c')))
    await heading(page, 'You are invited').waitFor()
    assert.equal(page.url(), relay + '/')
    assert.equal(await active(), 'player-name', 'the keyboard follows to the new invitation')
    // Stopping also ends a link that has no seat yet.
    stopped = true
    await join.click()
    await heading(page, 'Ask for a new link').waitFor()
    await page.getByRole('alert').filter({ hasText: 'stopped Internet sharing' }).waitFor()
    stopped = false
    // Links that arrive while the page still starts. The last one counts and none stays in the address.
    let start = () => {}
    catalogue = new Promise(resolve => { start = resolve })
    await page.goto(relay + '/#join=AAAABBBB')
    await page.reload()
    await paste('#guest=' + secret('d'))
    await page.waitForFunction(() => !location.hash)
    await paste('#guest=short')
    start()
    await heading(page, 'Ask for a new link').waitFor()
    assert.equal(await join.count(), 0)
    catalogue = new Promise(resolve => { start = resolve })
    await page.goto(relay + '/#join=AAAABBBB')
    await page.reload()
    for (const letter of ['d', 'e']) {
      await paste('#guest=' + secret(letter))
      await page.waitForFunction(() => !location.hash)
    }
    start()
    await heading(page, 'You are invited').waitFor()
    expected = secret('e')
    await join.click()
    await heading(page, "Jip's party").waitFor()
    // One that arrives together with the operator's first answer counts too.
    await page.addInitScript(() => {
      const late = sessionStorage.getItem('late')
      sessionStorage.removeItem('late')
      const { fetch } = globalThis
      if (late) globalThis.fetch = async (...request) => {
        const response = await fetch(...request)
        globalThis.fetch = fetch
        location.hash = late
        return response
      }
    })
    admitted = false
    await page.evaluate(late => { sessionStorage.setItem('late', late) }, '#guest=' + secret('g'))
    await page.reload()
    await heading(page, 'You are invited').waitFor()
    assert.equal(page.url(), relay + '/')
    expected = secret('g')
    await join.click()
    await heading(page, "Jip's party").waitFor()
    // The operator updates while a page with an unused link is open. The link survives the new page.
    expected = secret('f')
    await renewed(() => paste('#guest=' + expected))
    await heading(page, 'You are invited').waitFor()
    const good = answer
    answer = { ok: false, reason: 'version' }
    await renewed(() => join.click())
    answer = good
    await heading(page, 'You are invited').waitFor()
    assert.equal(page.url(), relay + '/')
    assert.equal(await page.evaluate(() => history.state), null, 'the link exists only in the page')
    await page.getByRole('alert').filter({ hasText: 'GameLobby was updated. Press Join party again.' }).waitFor()
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Lot')
    await join.click()
    await heading(page, "Jip's party").waitFor()

    // While the page for a newer link is on its way, the old page does nothing with its own.
    const gate = () => {
      let open = () => {}
      return [new Promise<void>(resolve => { open = resolve }), () => open()] as const
    }
    // Chrome's driver gets no answer from a page that is about to be replaced, so the page does this by itself.
    const pasteAndSubmit = async (hash: string) => {
      const submitted = page.waitForEvent('console', message => message.text() === 'submitted')
      await page.evaluate(hash => {
        document.addEventListener('submit', () => console.log('submitted'))
        location.hash = hash
        setTimeout(() => document.querySelector('form')!.requestSubmit(), 100)
      }, hash)
      await submitted
    }
    const arrive = async () => {
      const loaded = page.waitForEvent('load')
      open()
      await loaded
    }
    await renewed(() => paste('#guest=' + secret('h')))
    await heading(page, 'You are invited').waitFor()
    let count = sent.length
    let [wait, open] = gate()
    shell = wait
    await pasteAndSubmit('#guest=' + secret('i'))
    await page.waitForTimeout(400)
    assert.equal(sent.length, count, 'the old page asks for nothing')
    assert.equal(page.url(), relay + '/')
    await arrive()
    await heading(page, 'You are invited').waitFor()
    assert.equal(await page.getByText('GameLobby was updated').count(), 0, 'a new link needs no second press')

    // An answer about the older link cannot bring it back.
    const [asking, respond] = gate()
    verdict = asking
    answer = { ok: false, reason: 'version' }
    expected = secret('i')
    await join.click()
    await button(page, 'Joining').waitFor()
    for (let i = 0; i < 100 && sent.length === count; i++) await page.waitForTimeout(20)
    assert.equal(sent.length, count + 1)
    ;[wait, open] = gate()
    shell = wait
    await paste('#guest=' + secret('j'))
    respond()
    await page.waitForTimeout(300)
    await arrive()
    await heading(page, 'You are invited').waitFor()
    answer = welcome
    expected = secret('j')
    await join.click()
    await heading(page, "Jip's party").waitFor()
    assert.deepEqual(sent.slice(count), [secret('i'), secret('j')])

    // The new page does not come. The address stays clean, and a later try still has the link.
    await renewed(() => paste('#guest=' + secret('k')))
    await heading(page, 'You are invited').waitFor()
    expected = secret('k')
    answer = { ok: false, reason: 'version' }
    broken = true
    await join.click()
    await heading(page, 'Unavailable').waitFor()
    assert.equal(page.url(), relay + '/')
    broken = false
    count = sent.length
    // Another visit in the same tab knows nothing about it.
    await page.goto(relay + '/?other')
    await heading(page, 'Ask for a new link').waitFor()
    await page.goBack()
    await heading(page, 'You are invited').waitFor()
    await page.waitForTimeout(200)
    assert.equal(sent.length, count, 'only the player uses a link')
    // The browser drops the reload and stays on the old page, which can only try again.
    cancelled = true
    await join.click()
    await page.getByRole('alert').filter({ hasText: 'The new page is taking long.' }).waitFor()
    assert.equal(page.url(), relay + '/')
    cancelled = false
    answer = { ok: false, reason: 'expired' }
    await renewed(() => join.click())
    await heading(page, 'You are invited').waitFor()
    await page.waitForTimeout(200)
    assert.deepEqual(sent.slice(count), [secret('k')], 'only the player uses a link, and a second try only loads the page')
    await join.click()
    await heading(page, 'Ask for a new link').waitFor()
    await page.getByRole('alert').filter({ hasText: 'This link has expired.' }).waitFor()
    assert.deepEqual(sent.slice(count), [secret('k'), secret('k')])
    // The same link pasted into a lobby says what to do with it.
    await button(host, 'Leave').click()
    await button(host, 'Leave the party?').click()
    await pasteInvitation(host, relay + '/#guest=' + secret('c'))
    await button(host, 'Join').click()
    await host.getByRole('alert').filter({ hasText: 'Open this link in your browser' }).waitFor()
  },

  /** Two windows of one browser share the history, but each stays its own player. */
  async windows({ base }) {
    const context = await newContext()
    const [one, two] = [await context.newPage(), await context.newPage()]
    for (const [page, name] of [[one, 'Fenna'], [two, 'Guus']] as const) {
      await page.goto(base)
      await enterName(page, name)
    }
    const round = async () => {
      if (!await button(two, 'Rematch').count()) {
        await createParty(two, 'Signal')
        await button(two, 'Launch').click()
      } else await button(two, 'Rematch').click()
      await playing(two)
      for (let tap = 0; tap < 3; tap++) await game(two).getByText('Tap').click()
      await button(two, 'Rematch').waitFor()
    }
    await two.bringToFront()
    await round()
    await two.locator('.members .name, .scores th', { hasText: 'Guus' }).first().waitFor()
    await button(one, 'History').click()
    await one.locator('.rounds li').waitFor()
    await one.getByRole('switch', { name: 'Keep a history' }).uncheck()
    await round()
    await button(two, 'Settings').click()
    await two.getByRole('radio', { name: 'Dark' }).check()
    await button(two, 'History').click()
    assert.equal(await two.getByRole('switch', { name: 'Keep a history' }).isChecked(), false)
    assert.equal(await two.locator('.rounds li').count(), 1, 'nothing is recorded after the other window switched it off')
        // A failed deletion keeps the rounds in view and says so.
    await one.evaluate(() => { Storage.prototype.removeItem = () => { throw new Error('Blocked') } })
    await button(one, 'Clear history').click()
    await button(one, 'Clear all?').click()
    await one.getByRole('alert').filter({ hasText: 'could not be cleared' }).waitFor()
    assert.equal(await one.locator('.rounds li').count(), 1)
    await button(two, 'Clear history').click()
    await button(two, 'Clear all?').click()
    await one.locator('.rounds li').waitFor({ state: 'detached' })
    await button(one, 'Party').click()
    assert.equal(await one.getByLabel('Your name').inputValue(), 'Fenna', 'each window keeps its own name')
  },

  /** The interface suits the screen by itself. Whoever wants it smaller or larger says so once on this device. */
  async scale({ base }) {
    const rem = (page: Page) => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
    const at = atScale
    const row = (page: Page) => page.getByRole('group', { name: 'Interface size' })
    const settings = async (page: Page) => {
      await page.locator('.rail .settings').click()
      await heading(page, 'Settings').waitFor()
    }
    const open = async (context: BrowserContext) => {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      page.on('pageerror', error => { failed = true; console.error('FAIL  scale', error.message) })
      await page.goto(base)
      await page.locator('h1').waitFor()
      return page
    }
    // The size in CSS pixels, so after the system has enlarged everything, and how many dots each of them has.
    for (const [width, height, dots, percent] of [[3840, 1600, 1, 135], [1200, 1600, 1, 115], [2560, 1440, 1, 125], [2560, 1440, 1.5, 125], [1920, 1080, 2, 110], [1536, 864, 1.25, 100], [1366, 768, 1, 100], [390, 844, 3, 100]] as const) {
      const context = await newContext({ screen: { width, height }, viewport: { width: Math.min(width, 1100), height: Math.min(height, 760) }, deviceScaleFactor: dots })
      const page = await open(context)
      assert.equal(await rem(page), 16 * percent / 100, `${width} x ${height} at ${dots}`)
      await settings(page)
      assert.equal(await button(page, `Automatic (${percent}%)`).getAttribute('aria-pressed'), 'true')
      await context.close()
    }

    const context = await newContext({ screen: { width: 3840, height: 1600 }, viewport: { width: 1280, height: 800 } })
    await context.addInitScript('globalThis.__name = value => value')
    // Every size that a frame could have shown, from the first thing on the page.
    await context.addInitScript(() => {
      const seen = new Set<string>()
      Object.assign(window, { seen })
      const look = () => {
        if (document.querySelector('#app *')) seen.add(getComputedStyle(document.documentElement).fontSize)
        requestAnimationFrame(look)
      }
      look()
    })
    const page = await open(context), other = await open(context)
    const own = keyboard(page), says = row(page).getByRole('status')
    if (engine === 'chromium') {
      await page.bringToFront()
      // A window of another size on the same screen, and then the same window on another screen.
      const device = await context.newCDPSession(page)
      const put = (width: number, height: number, screenWidth: number, screenHeight: number, deviceScaleFactor = 1) =>
        device.send('Emulation.setDeviceMetricsOverride', { width, height, screenWidth, screenHeight, deviceScaleFactor, mobile: false })
      await put(900, 700, 3840, 1600)
      await page.waitForFunction(() => innerWidth === 900)
      assert.equal(await rem(page), 21.6, 'the size of the window makes no difference')
      for (const [width, height, percent, dots] of [[1920, 1080, 110, 1], [3840, 1600, 135, 1], [1536, 864, 100, 1.25], [3840, 1600, 135, 1]] as const) {
        await put(900, 700, width, height, dots)
        await at(page, percent)
      }
      await put(1280, 800, 3840, 1600)
      await page.waitForFunction(() => innerWidth === 1280)
      await at(page, 135)
    }

    await settings(page)
    await settings(other)
    await own.reach('Larger')
    await own.press('Enter')
    await at(page, 140)
    await at(other, 140)
    assert.equal(await says.textContent(), '140%')
    assert.equal(await button(page, 'Automatic (135%)').getAttribute('aria-pressed'), 'false')
    await own.press('Space')
    await at(page, 145)
    await button(other, 'Smaller').click()
    await at(page, 140)
    await page.reload()
    await page.locator('h1').waitFor()
    await page.waitForTimeout(100)
    assert.deepEqual(await page.evaluate('[...seen]'), ['22.4px'], 'it never shows in another size')
    await settings(page)
    // At either end the keyboard goes on at the other button.
    for (const [name, last, percent] of [['Larger', 'Smaller', 200], ['Smaller', 'Larger', 75]] as const) {
      await own.reach(name, name === 'Larger' ? tabKey : 'Shift+' + tabKey)
      for (let steps = 0; steps < 30 && await own.place() === name; steps++) await own.press('Enter')
      await at(page, percent)
      assert.equal(await own.place(), last)
      assert.equal(await button(page, name).isDisabled(), true)
    }
    await button(page, 'Automatic (135%)').click()
    await at(page, 135)
    await at(other, 135)
    assert.equal(JSON.parse((await page.evaluate(() => localStorage.getItem('gamelobby.profile')))!).scale, undefined, 'the way back leaves nothing behind')
  },

  /** With the largest interface in a small window everything stays in reach, in both themes. */
  async scaleSmall({ base }) {
    for (const theme of ['light', 'dark'] as const) {
      const context = await newContext({ screen: { width: 1920, height: 1080 }, viewport: { width: 720, height: 500 }, colorScheme: theme })
      await context.addInitScript(theme => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', theme, scale: 200 })), theme)
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      await page.goto(base)
      await page.locator('h1').waitFor()
      const reachable = async (where: string) => {
        const scope = page.locator(await page.locator('dialog[open]').count() ? 'dialog[open]' : 'body')
        const controls = scope.locator('button:not(:disabled), input:not([aria-hidden]), select')
        let seen = 0
        for (const control of await controls.all()) {
          if (!await control.isVisible()) continue
          // A choice is its whole label.
          const place = await control.getAttribute('type') === 'radio' ? control.locator('xpath=ancestor::label') : control
          await place.evaluate(node => node.scrollIntoView({ block: 'nearest' }))
          const name = await place.evaluate(node => node.getAttribute('aria-label') || node.textContent || node.id)
          assert.ok(await place.evaluate(node => {
            const { left, top, right, bottom } = node.getBoundingClientRect()
            return left >= -1 && top >= -1 && right <= innerWidth + 1 && bottom <= innerHeight + 1 && node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
          }), `${name} is in reach ${where}, ${theme}`)
          seen++
        }
        assert.ok(seen > 2, `${seen} controls ${where}`)
        assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.scroll, .content, dialog[open]')].every(node => node.scrollWidth <= node.clientWidth + 1)), `nothing scrolls sideways ${where}, ${theme}`)
      }
      await reachable('in the library')
      await page.locator('.rail .settings').click()
      await page.getByText('This window has room for 135%. A larger one gets 200%.', { exact: true }).waitFor()
      await reachable('in the settings')
      const section = page.getByRole('combobox', { name: 'Section' })
      for (const name of ['Controls and mouse', 'Game settings', 'Downloads']) {
        await section.selectOption(name)
        await reachable(`in ${name}`)
      }
      await page.locator('.rail .history').click()
      await reachable('in the history')
      await createParty(page, 'Signal')
      await heading(page, 'Your party').waitFor()
      await reachable('in the party')
      await openMaps(page, 'at 200%')
      await reachable('in the list of maps')
      await page.keyboard.press('Escape')
      await page.locator('.rail .settings').click()
      await section.selectOption('General')
      // The first press already does something.
      await button(page, 'Smaller').click()
      await page.getByRole('group', { name: 'Interface size' }).getByText('130%', { exact: true }).waitFor()
      assert.ok(Math.abs(await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize)) - 20.8) < 0.01)
      await context.close()
    }
  },

  /** The lobby around a game grows. The game itself has the same dots, sizes and mouse at every scale, and a change waits until it is over. */
  async scaleGame() {
    const canCapture = engine !== 'webkit' || await checkWebKitPointer(browser)
    if (!canCapture) console.log('SKIP  WebKit denied pointer lock even outside the game.')
    const { base } = await serve(4, 'guides')
    const context = await newContext({ screen: { width: 1536, height: 864 }, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.25 })
    const page = await context.newPage(), other = await context.newPage()
    for (const one of [page, other]) {
      one.setDefaultTimeout(8000)
      one.on('pageerror', error => { failed = true; console.error('FAIL  scaleGame', error.message) })
      await one.goto(base)
      await one.locator('h1').waitFor()
    }
    const at = atScale
    // Somebody changes it in another window, which shows its new size at once.
    await other.locator('.rail .settings').click()
    const row = other.getByRole('group', { name: 'Interface size' })
    const choose = async (percent?: number) => {
      if (percent === undefined) await button(row, /^Automatic/).click()
      // The other window stays in the background. Use the keyboard so each
      // step doesn't wait on animation frames that Chrome throttles there.
      for (let steps = 0; percent !== undefined; steps++) {
        const now = parseInt((await row.getByRole('status').textContent())!)
        if (now === percent) break
        assert.ok(steps < 25, `Could not change the interface from ${now}% to ${percent}%`)
        await button(row, now < percent ? 'Larger' : 'Smaller').press('Enter')
      }
      await at(other, percent ?? 100)
    }
    // The last size that this window heard of.
    await page.evaluate(() => addEventListener('storage', ({ key, newValue }) => { if (key === 'gamelobby.profile') document.body.dataset.told = String(JSON.parse(newValue!).scale ?? 'automatic') }))
    const hears = (percent?: number) => page.locator(`body[data-told="${percent ?? 'automatic'}"]`).waitFor()
    await page.bringToFront()
    await enterName(page, 'Noor')
    await createParty(page, 'Signal')
    const device = engine === 'chromium' && await context.newCDPSession(page)
    const onScreen = async (screenWidth: number, screenHeight: number) => device && device.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, screenWidth, screenHeight, deviceScaleFactor: 1.25, mobile: false })
    const body = game(page).locator('body')
    const inside = () => body.evaluate(() => ({ width: innerWidth, height: innerHeight, dots: devicePixelRatio, text: getComputedStyle(document.documentElement).fontSize, zoom: visualViewport!.scale }))
    const outside = () => page.locator('iframe').evaluate(node => {
      const { left, top, width, height } = node.getBoundingClientRect(), { zoom, transform, scale } = getComputedStyle(node)
      return { left, top, width, height, zoom, transform, scale }
    })
    const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))))
    const plain = { zoom: '1', transform: 'none', scale: 'none' }
    const sizes = [[100, 48], [75, 36], [135, 64], [200, 96], [undefined, 48]] as const
    for (const [index, [percent, bar]] of sizes.entries()) {
      await choose(percent)
      await at(page, percent ?? 100)
      await button(page, /^(Launch|Rematch)$/).click()
      await playing(page)
      await body.evaluate(() => {
        addEventListener('mousemove', ({ clientX, clientY }) => { document.body.dataset.mouse = `${clientX} ${clientY}` })
        addEventListener('resize', () => { document.body.dataset.resized = 'true' })
      })
      assert.equal(await page.locator('.matchbar').evaluate(node => node.getBoundingClientRect().height), bar)
      // Below the bar it has all that is left, in whole pixels.
      assert.deepEqual(await outside(), { left: 0, top: bar, width: 1280, height: 800 - bar, ...plain })
      assert.deepEqual(await inside(), { width: 1280, height: 800 - bar, dots: 1.25, text: '16px', zoom: 1 })
      if (canCapture) {
        // With the mouse it has the whole window, whatever the scale.
        await game(page).locator('#capture').click()
        await page.waitForFunction(() => document.getElementById('app')!.hidden)
        assert.deepEqual(await outside(), { left: 0, top: 0, width: 1280, height: 800, ...plain })
        assert.deepEqual(await inside(), { width: 1280, height: 800, dots: 1.25, text: '16px', zoom: 1 })
        await body.evaluate(() => document.exitPointerLock())
        await page.waitForFunction(() => !document.getElementById('app')!.hidden)
      }
      // As long as it is there, nothing about it moves, whatever is open beside or above it.
      const next = sizes[(index + 1) % sizes.length]![0]
      const holds = async (where: string, x: number) => {
        await frames()
        await body.evaluate(() => { delete document.body.dataset.resized })
        const before = [await outside(), await inside()]
        const still = async (after: string) => {
          await frames()
          const what = `${after} during a game at ${percent ?? 'automatic'} ${where}`
          assert.deepEqual([await outside(), await inside()], before, what)
          assert.equal(await body.getAttribute('data-resized'), null, 'no resize, ' + what)
          await at(page, percent ?? 100)
          await page.mouse.move(x + 1, 401)
          await page.mouse.move(x, 400)
          await game(page).locator(`body[data-mouse="${x} ${400 - bar}"]`).waitFor()
        }
        for (const chosen of [150, 75, next]) {
          await choose(chosen)
          await hears(chosen)
          await still(`${chosen ?? 'automatic'} elsewhere`)
        }
        if (device) {
          await onScreen(3840, 1600)
          await still('another screen')
          await onScreen(1536, 864)
          await still('the first screen')
        }
        await choose(percent)
        await hears(percent)
      }
      await holds('with the mouse free', 300)
      await button(page, 'Preferences').click()
      await page.locator('.sheet').waitFor()
      await holds('with Preferences open', 300)
      await button(page.locator('.sheet'), 'Close').click()
      // A larger guide covers the game, which then has no place for a mouse.
      if ((percent ?? 100) <= 100) {
        await button(page, 'Guide').click()
        await page.waitForFunction(() => document.querySelector('iframe')!.getBoundingClientRect().width < 1000)
        await holds('beside the guide', 300)
        await button(page, 'Close guide').click()
        await page.waitForFunction(() => document.querySelector('iframe')!.getBoundingClientRect().width === 1280)
      }
      await choose(next)
      await button(page, 'End match').click()
      await button(page, 'End for everyone?').click()
      await page.locator('iframe').waitFor({ state: 'detached' })
      await at(page, next ?? 100)
      if (device && next === undefined) {
        await page.bringToFront()
        await onScreen(3840, 1600)
        await at(page, 135)
        await onScreen(1536, 864)
        await at(page, 100)
      }
    }
  },

  /** Another size moves the page and its menu. Who changes it with the keyboard keeps seeing where they are. */
  async scaleFocus({ base }) {
    for (const [width, height] of [[720, 540], [1280, 800], [390, 844], [800, 480]] as const) {
      const context = await newContext({ screen: { width: 1920, height: 1080 }, viewport: { width, height } })
      const page = await context.newPage(), own = keyboard(page)
      page.setDefaultTimeout(8000)
      await page.goto(base)
      await page.locator('h1').waitFor()
      await page.locator('.rail .settings').click()
      const says = page.getByRole('group', { name: 'Interface size' }).getByRole('status')
      const visible = async () => {
        const where = `${await own.place()} at ${await says.textContent()} in ${width} x ${height}`
        assert.ok(await inView(page.locator(':focus')), `${where} is in view`)
        // The line around it too.
        assert.ok(await page.locator(':focus').evaluate(node => {
          const { left, top, right, bottom } = node.getBoundingClientRect(), x = (left + right) / 2
          return [top - 4, bottom + 4].every(y => document.querySelector('.content')!.contains(document.elementFromPoint(x, y)))
        }), `the line around ${where} is in view`)
      }
      await own.reach('Larger')
      const seen = new Set<string>()
      for (const [name, key] of [['Larger', tabKey], ['Smaller', 'Shift+' + tabKey], ['Larger', tabKey]] as const) {
        await own.reach(name, key)
        for (let steps = 0; steps < 30 && await own.place() === name; steps++) {
          await own.press('Enter')
          await visible()
          seen.add((await says.textContent())!)
        }
      }
      assert.ok(seen.has('75%') && seen.size > 9, `${seen.size} sizes in ${width} x ${height}`)
      await own.reach('Automatic (110%)')
      await own.press('Enter')
      await visible()
      await context.close()
    }
  },

  /** The page of a game beside the library plays, whatever the library looks for. */
  async besideSearch({ open }) {
    const page = await open('Ada')
    await openGame(page, 'Signal')
    await button(page, 'Panel').click()
    await button(page.getByRole('navigation', { name: 'Games' }), /^Explore/).click()
    await page.getByLabel('Search games').fill('zebra')
    await heading(page, 'No game fits all of this').waitFor()
    const panel = page.locator('.documents')
    assert.equal(await panel.locator('.map').count(), 2)
    await panel.getByText('Starts on Relay.', { exact: true }).waitFor()
    await button(panel, 'Create party').click()
    await heading(page, 'Your party').waitFor()
  },

  /** A smaller window takes cards away from the first page. Whoever was on one of them goes on with a game. */
  async homeNarrower({ base }) {
    const context = await newContext({ viewport: { width: 2560, height: 1392 } })
    await withInvented(context)
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.goto(base)
    await page.locator('#games-new .game').first().waitFor()
    assert.equal(await page.locator('.shelf', { has: page.locator('#games-new') }).locator('header small').count(), 0, 'what is new has no number')
    const names = () => page.locator('#games-new .game h3').allTextContents(), wide = await names()
    // Three and fewer columns all show the same first ones, so nothing would leave between those.
    assert.ok(wide.length >= 5, `${wide.length} games from four columns on`)
    const last = await page.locator('#games-new .game h3 button').last().elementHandle()
    await last!.focus()
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.waitForFunction(card => !card!.isConnected, last)
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.deepEqual(await names(), wide.slice(0, 3))
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), wide[2], 'the nearest one that is still there has the keyboard')
    assert.ok(await inView(page.locator('#games-new .game h3 button').last()))
  },

  /** The line around what has the keyboard is whole in the narrowest windows, on every stop of Home and in the page of a game. */
  async rings({ base }) {
    const context = await newContext({ viewport: { width: 390, height: 844 } })
    await withInvented(context)
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.goto(base)
    const cut = () => page.evaluate(() => {
      const at = document.activeElement!, name = at.getAttribute('aria-label') ?? at.textContent
      let marked: Element | null = at
      // A field has a line of its own, drawn on its edge.
      if (at.matches('.field') && getComputedStyle(at).boxShadow !== 'none') return []
      while (marked && getComputedStyle(marked).outlineStyle === 'none') marked = marked.parentElement
      if (!marked) return [`no line around ${name}`]
      const { outlineOffset, outlineWidth } = getComputedStyle(marked), room = Math.max(0, parseFloat(outlineOffset) + parseFloat(outlineWidth)), box = marked.getBoundingClientRect(), cut: string[] = []
      for (let around = marked.parentElement; around; around = around.parentElement) {
        if (getComputedStyle(around).overflow === 'visible' && around !== document.documentElement) continue
        const { left, top } = around.getBoundingClientRect(), from = { x: left + around.clientLeft, y: top + around.clientTop }
        if (box.left - room < from.x - 1 || box.top - room < from.y - 1 || box.right + room > from.x + around.clientWidth + 1 || box.bottom + room > from.y + around.clientHeight + 1) cut.push(`${name} by ${around.className || around.tagName}`)
      }
      return cut
    })
    for (const [width, height] of [[390, 844], [720, 540]] as const) {
      await page.setViewportSize({ width, height })
      await page.reload()
      await page.locator('#games-new .game').nth(2).waitFor()
      const stops = new Set<string>()
      for (let stop = 0; stop < 40; stop++) {
        await page.keyboard.press(tabKey)
        // After the last one the browser itself has the keyboard.
        if (await page.evaluate(() => document.activeElement === document.body)) break
        stops.add(await page.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent ?? ''))
        assert.deepEqual(await cut(), [], `${width} x ${height}`)
      }
      assert.ok([...stops].filter(name => name.startsWith('Favorite ')).length === 3, 'every card was on the way')
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('#games-new .game h3 button').first().press('Enter')
    await page.locator('.pane').waitFor()
    await page.locator('.pane').focus()
    await page.keyboard.press(tabKey)
    await page.keyboard.press(tabKey.replace('Tab', 'Shift+Tab'))
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'pane')
    assert.deepEqual(await cut(), [])
  },

  /** A friend who leaves takes a whole section along. Whoever was on a game in it goes on in the next section. */
  async homeLeaves({ open }) {
    const host = await open('Morgan')
    // Two old games for two, and newer ones that all need more players.
    await withInvented(host.context(), invented.map((game, index) => index < 2 ? { ...game, released: `2020-01-0${index + 1}`, maps: game.maps.map(map => ({ ...map, minPlayers: 1, maxPlayers: 4 })) }
      : { ...game, released: `2026-${String(1 + index % 12).padStart(2, '0')}-10`, maps: game.maps.map(map => ({ ...map, minPlayers: 3, maxPlayers: 8 })) }))
    await host.reload()
    // The server has only its own games, and none of those is new.
    const tab = (name: string) => host.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: new RegExp(`^${name}`) })
    await tab('Explore').click()
    await createParty(host, 'Signal')
    const guest = await invite(host, 'River')
    await host.setViewportSize({ width: 1280, height: 480 })
    await toPage(host, 'games')
    await tab('Home').click()
    const fits = host.locator('#games-fits .game h3 button'), first = host.locator('#games-new .game h3 button').first()
    await fits.first().focus()
    await host.keyboard.press(tabKey)
    await host.keyboard.press(tabKey.replace('Tab', 'Shift+Tab'))
    const gone = await host.evaluate(() => document.activeElement?.textContent), next = await first.textContent()
    assert.equal(gone, await fits.first().textContent())
    await button(guest, 'Leave').click()
    await button(guest, 'Leave the party?').click()
    await fits.first().waitFor({ state: 'detached' })
    await host.waitForFunction(() => document.activeElement !== document.body)
    assert.equal(await host.locator('.home .game', { hasText: gone! }).count(), 0, 'the game shows nowhere else')
    assert.equal(await host.evaluate(() => document.activeElement?.textContent), next)
    assert.ok(await inView(first), 'the next game is in view')
  },

  /** A wide page shows the settings below the players, and the keyboard goes down each column in turn. A window that gets another size keeps the keyboard where it was. */
  async wideParty() {
    const { create } = await serve(4, 'modes'), host = await create('Morgan', 'Dash')
    await invite(host, 'River')
    const at = () => host.evaluate(() => {
      const node = document.activeElement!
      return (node.getAttribute('aria-label') || node.id || (node.closest('label') ?? node).textContent || node.tagName).replace(/ · .*/, '')
    })
    const way = async () => {
      const names: string[] = []
      await host.locator('.stage').getByRole('button').first().focus()
      for (names.push(await at()); names.length < 30 && names.at(-1) !== 'launch'; names.push(await at())) await host.keyboard.press(tabKey)
      return names.filter(name => !['BODY', 'Download now'].includes(name))
    }
    const size = async (width: number, height: number, wide: boolean) => {
      await host.setViewportSize({ width, height })
      await host.waitForFunction(wide => !!document.querySelector('.side .setup') !== wide, wide)
    }
    const stage = ['Change game or map', 'Change mode', 'Remove Relay from the queue'], places = ['Sit out', 'Move River'], settings = ['Match', 'party-mode', 'party-teams', 'map-goal', 'game-practice', 'game-pace'], side = ['Remove River', 'Invite link', 'Copy link'], bar = ['Leave', 'launch']
    await size(1280, 800, false)
    assert.deepEqual(await way(), [...stage, ...places, 'Add a game', ...side, ...settings, ...bar])
    await size(2560, 1300, true)
    assert.deepEqual(await way(), [...stage, 'Add a game', ...places, ...settings, ...side, ...bar])
    // The parts that change places, and one that stays.
    for (const control of [host.locator('#game-pace'), host.locator('#party-mode'), button(host, 'Add a game'), button(host, 'Sit out'), button(host, 'Copy link')]) {
      await control.focus()
      const name = await at()
      for (const [width, height, wide] of [[1280, 800, false], [2560, 1300, true]] as const) {
        await size(width, height, wide)
        await host.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.equal(await at(), name, `the keyboard stays at ${width} x ${height}`)
      }
    }
    // What is chosen in the settings stays as well.
    await host.locator('.setup').getByRole('radio', { name: 'You' }).check()
    await size(1280, 800, false)
    assert.ok(await host.locator('.setup').getByRole('radio', { name: 'You' }).isChecked())

    // What somebody opened or is typing stays too, also in a browser that can only take a part out and put it back.
    const { create: start } = await serve(4, 'many')
    for (const simple of [false, true]) {
      const page = await start(simple ? 'Noor' : 'Isa'), at = () => page.evaluate(() => document.activeElement!.id), how = simple ? 'without moveBefore' : 'with moveBefore'
      if (simple) await page.evaluate(() => { delete (Element.prototype as { moveBefore?: unknown }).moveBefore })
      else if (engine === 'chromium') assert.ok(await page.evaluate(() => 'moveBefore' in Element.prototype))
      const cross = async (wide: boolean) => {
        await page.setViewportSize(wide ? { width: 2560, height: 1300 } : { width: 1280, height: 800 })
        await page.waitForFunction(wide => !!document.querySelector('.side .setup') !== wide, wide)
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      }
      await cross(false)
      const target = page.getByRole('spinbutton', { name: 'Target' }), before = await target.getAttribute('aria-valuenow')
      await target.focus()
      await page.keyboard.type('1')
      for (const wide of [true, false]) {
        await cross(wide)
        assert.deepEqual([await at(), await target.inputValue(), await target.getAttribute('aria-valuenow')], ['map-goal', '1', before], `a number half typed, ${how}`)
      }
      await page.keyboard.type('2')
      assert.equal(await target.inputValue(), '12', `the next digit comes after it, ${how}`)
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Backspace')
      await page.keyboard.type('7')
      await page.keyboard.press('Tab')
      await page.waitForFunction(() => document.querySelector('#map-goal')!.getAttribute('aria-valuenow') === '7')

      await page.locator('.setup').getByRole('radio', { name: 'You' }).check()
      await button(page, /^Show all \d+ controls$/).click()
      const last = page.locator('#local-extra9')
      await last.focus()
      await page.keyboard.press(tabKey.replace('Tab', 'Shift+Tab'))
      await page.keyboard.press(tabKey)
      for (const wide of [true, false]) {
        await cross(wide)
        assert.equal(await at(), 'local-extra9', `the same control has the keyboard, ${how}`)
        assert.ok(await inView(last), `and is in view, ${how}`)
      }
      assert.ok(await button(page, 'Show fewer').isVisible(), `the controls stay open, ${how}`)

      // A key that somebody is about to choose, and a slider in the middle of a drag.
      const key = page.locator('.binding .key').first()
      await key.click()
      for (const wide of [true, false]) {
        await cross(wide)
        assert.equal(await key.textContent(), 'Press a key', `it still waits for the key, ${how}`)
      }
      await page.keyboard.press('k')
      await page.waitForFunction(() => document.querySelector('.binding .key')!.textContent === 'K')
      const slider = page.locator('.setup .number input[type=range]').first(), number = page.locator('.setup .number').first().getByRole('spinbutton')
      await slider.scrollIntoViewIfNeeded()
      const was = await number.getAttribute('aria-valuenow'), bar = (await slider.boundingBox())!
      await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2)
      await page.mouse.down()
      await page.mouse.move(bar.x + bar.width * 0.8, bar.y + bar.height / 2, { steps: 4 })
      const chosen = await slider.inputValue()
      assert.notEqual(chosen, was)
      await cross(true)
      await page.mouse.up()
      await page.waitForFunction(chosen => document.querySelector('.setup .number [role=spinbutton]')!.getAttribute('aria-valuenow') === chosen, chosen, { timeout: 3000 })
        .catch(async () => assert.fail(`the slider keeps its value, ${how}: ${await number.getAttribute('aria-valuenow')} instead of ${chosen}, was ${was}`))
      assert.equal(await slider.inputValue(), chosen)
      await page.context().close()
    }
  },

  /** With few games, every card of a section can make way for others at once. The keyboard goes to one of those. */
  async homeShifts({ open }) {
    const host = await open('Morgan')
    // Seven new games for two. Three of them stand with what fits the party, and the other four below it.
    await host.context().route('**/catalog.json', async route => {
      const response = await route.fetch(), { games, ...rest } = await response.json()
      const older = games.map(({ released, ...game }: typeof invented[number]) => ({ ...game, maps: game.maps.map(map => ({ ...map, minPlayers: 3, maxPlayers: 8 })) }))
      const newer = invented.slice(0, 7).map((game, index) => ({ ...game, released: `2026-01-1${index}`, maps: game.maps.map(map => ({ ...map, minPlayers: 1, maxPlayers: 4 })) }))
      await route.fulfill({ response, json: { ...rest, games: [...older, ...newer] } })
    })
    await host.reload()
    const tab = (name: string) => host.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: new RegExp(`^${name}`) })
    await tab('Explore').click()
    await createParty(host, 'Signal')
    const guest = await invite(host, 'River')
    await host.setViewportSize({ width: 1280, height: 720 })
    await toPage(host, 'games')
    await tab('Home').click()
    const fits = host.locator('#games-fits .game h3 button'), fresh = host.locator('#games-new .game h3 button')
    await fits.first().waitFor()
    const before = await fresh.allTextContents()
    assert.deepEqual([await fits.count(), before.length], [3, 4])
    await fresh.first().focus()
    await button(guest, 'Leave').click()
    await button(guest, 'Leave the party?').click()
    await fits.first().waitFor({ state: 'detached' })
    await host.waitForFunction(() => document.activeElement !== document.body)
    const after = await fresh.allTextContents()
    assert.ok(!after.some(name => before.includes(name)), 'all of them made way')
    assert.equal(await host.evaluate(() => document.activeElement?.textContent), after[0])
  },

  /** A computer with a mouse that somebody can touch. Its controls grow for a finger, and the mouse gets its dense page back. */
  async scaleHybrid({ base }) {
    const context = await newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true })
    await context.addInitScript(() => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', scale: 75 })))
    // No browser lets a test have both pointers, so the page hears that it does.
    await context.addInitScript(() => {
      const real = window.matchMedia.bind(window)
      window.matchMedia = query => real(/pointer/.test(query) ? /any-pointer|fine/.test(query) ? 'all' : 'not all' : query)
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.goto(base)
    await openGame(page, 'Signal')
    const shut = page.locator('.tab .remove').first(), high = async () => (await shut.boundingBox())!.height
    assert.ok(await high() < 30, 'dense for a mouse')
    await page.locator('.documents h2').first().tap()
    await page.waitForFunction(() => 'finger' in document.documentElement.dataset)
    assert.ok(await high() >= 44 && (await button(page.locator('.documents'), 'Close').boundingBox())!.height >= 44, 'room for a finger')
    await page.mouse.move(400, 300)
    await page.mouse.move(420, 310)
    await page.waitForFunction(() => !('finger' in document.documentElement.dataset))
    assert.ok(await high() < 30)
  },

  /** A finger needs 44 pixels, however small the interface is. What reaches out of the bar would take presses from the game. */
  async scaleTouch() {
    const { base } = await serve(4, 'guides')
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      const context = await newContext({ screen: { width, height }, viewport: { width, height }, hasTouch: true, ...engine !== 'firefox' && { isMobile: true } })
      await context.addInitScript('globalThis.__name = value => value')
      await context.addInitScript(() => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', scale: 75 })))
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      await page.goto(base)
      await page.locator('h1').waitFor()
      if (!await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
        console.log(`SKIP  ${engine} has no finger here.`)
        return
      }
      const small: string[] = []
      const check = async (where: string, on = page) => small.push(...await on.evaluate(where => {
        const scope = document.querySelector('dialog[open]') ?? document.body, faults: string[] = []
        for (const node of scope.querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled:not([aria-hidden]), select:enabled')) {
          const area = node.matches('[type=radio], [type=checkbox]') && node.closest('label') || node
          if (!area.checkVisibility({ visibilityProperty: true }) || area.getBoundingClientRect().width < 2) continue
          area.scrollIntoView({ block: 'center', inline: 'center' })
          const box = area.getBoundingClientRect(), x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2
          const hit = (dx: number, dy: number) => { const at = document.elementFromPoint(x + dx, y + dy); return !!at && (area.contains(at) || at.contains(area) && at.matches('label, button')) }
          // Something lies over it, such as a question in front of the page.
          if (!hit(0, 0)) continue
          // How far a press reaches, which can be more or less than what shows.
          const reach = (dx: number, dy: number) => { let far = 0; while (far < 48 && hit(dx * (far + 0.5), dy * (far + 0.5))) far += 0.5; return far }
          const wide = reach(-1, 0) + reach(1, 0), high = reach(0, -1) + reach(0, 1)
          if (wide < 43 || high < 43) faults.push(`${where}: ${node.getAttribute('aria-label') || node.textContent || node.id || node.className} ${wide} x ${high}`)
        }
        return faults
      }, `${where} at ${width}`))
      await check('library')
      // Only a larger library has filters.
      const large = await context.newPage()
      large.setDefaultTimeout(8000)
      await large.route('**/catalog.json', async route => {
        const catalog = await (await route.fetch()).json()
        await route.fulfill({ json: { ...catalog, games: [...catalog.games, ...invented] } })
      })
      await large.goto(base)
      await button(large, /^Explore/).first().click()
      if (await button(large, /^Filters/).isVisible()) await button(large, /^Filters/).click()
      await large.locator('.steps label').nth(2).click()
      await large.locator('.chips button').first().waitFor()
      await check('filters', large)
      await large.close()
      const only = await context.newPage()
      only.setDefaultTimeout(8000)
      await only.route('**/catalog.json', async route => {
        const catalog = await (await route.fetch()).json()
        await route.fulfill({ json: { ...catalog, games: catalog.games.slice(0, 1) } })
      })
      await only.goto(base)
      await only.locator('.library .game-page').waitFor()
      await check('the only game', only)
      await only.close()
      // Long enough for a list of its sections.
      await button(await openGame(page, 'Echo'), 'Guide').click()
      await page.getByRole('navigation', { name: 'Sections' }).waitFor()
      await check('a long guide')
      await openGame(page, 'Signal')
      await check('an open game')
      // Only the narrowest windows have a list of what is open instead of a row of tabs.
      if (width < 500) {
        const list = page.locator('.chooser > button')
        await page.setViewportSize({ width: 360, height })
        await list.click()
        await check('the list of what is open')
        await list.click()
        await page.setViewportSize({ width, height })
      } else {
        await button(page, 'Panel').click()
        await check('a panel')
        await button(page, 'Floating').click()
      }
      await toPage(page, 'settings')
      await check('settings')
      for (const part of ['Game settings', 'Downloads']) {
        await openPart(page, part)
        await check(part)
      }
      await openPart(page, 'Controls and mouse')
      await check('controls')
      // What the player chose has a way back beside it, which takes no room from the key. Another key can have a wider or a narrower name.
      const edit = async (speed: Locator, value: string, key: Locator, code: string) => {
        const end = async () => { const { x, width } = (await key.boundingBox())!; return x + width }, before = await end(), resets = await page.locator('.undo').count()
        await speed.fill(value)
        await speed.press('Enter')
        await key.click()
        await page.keyboard.press(code)
        await page.waitForFunction(count => document.querySelectorAll('.undo').length === count, resets + 2)
        assert.ok(Math.abs(await end() - before) < 0.1, 'the key keeps its place')
        // The same key where there is nothing to undo.
        const { beside, alone, over } = await key.evaluate(node => {
          const size = () => { const { x, width } = node.getBoundingClientRect(); return [x, width] }, undo = node.closest('.cell')!.querySelector('.undo')!, beside = size(), none = document.createElement('i')
          const a = node.getBoundingClientRect(), b = undo.getBoundingClientRect(), over = a.right > b.left && b.right > a.left && a.bottom > b.top && b.bottom > a.top
          undo.replaceWith(none)
          const alone = size()
          none.replaceWith(undo)
          return { beside, alone, over }
        })
        assert.deepEqual(beside, alone, 'the way back takes no room from the key')
        assert.ok(!over, 'the way back lies beside the key')
      }
      await edit(page.locator('#every-sensitivity'), '2.5', page.locator('#every-jump'), 'KeyJ')
      await check('controls of every shooter with a choice')
      const places = page.getByRole('combobox', { name: 'Controls for' })
      if (await places.isVisible()) await places.selectOption('signal')
      else await page.getByRole('navigation', { name: 'Controls for' }).getByRole('button', { name: /^Signal/ }).click()
      await heading(page, 'Signal').waitFor()
      await edit(page.locator('#own-aim'), '3', page.locator('#own-lean'), 'KeyN')
      await check('controls of a game with a choice')
      await page.locator('.rail .history').click()
      await check('history')
      await createParty(page, 'Signal')
      await heading(page, 'Your party').waitFor()
      await check('party')
      await button(page, /^Change (game or )?map$/).click()
      await check('maps')
      await page.keyboard.press('Escape')
      await button(page, 'Launch').click()
      await playing(page)
      await check('game')
      const bar = await page.locator('.matchbar').evaluate(node => node.getBoundingClientRect().height)
      for (const part of await page.locator('.matchbar button').all()) {
        const { y, height } = (await part.boundingBox())!
        assert.ok(y >= 0 && y + height <= bar, `${await part.textContent()} ends at ${y + height} in a bar of ${bar}`)
      }
      // Every point of the game belongs to the game, from its first line on.
      assert.deepEqual(await page.evaluate(() => {
        const { left, top, right, bottom } = document.querySelector('iframe')!.getBoundingClientRect(), taken: string[] = []
        for (let x = left + 1; x < right; x += 4) for (let y = top + 0.5; y < bottom; y += y < top + 16 ? 2 : 50) {
          const at = document.elementFromPoint(x, y)
          if (at?.tagName !== 'IFRAME') taken.push(`${x} ${y} ${at?.className}`)
        }
        return [top, ...taken]
      }), [bar], 'nothing lies over the game')
      await button(page, 'Preferences').click()
      await page.locator('.sheet .undo').first().waitFor()
      await check('preferences')
      await button(page.locator('.sheet'), 'Close').click()
      await button(page, 'Guide').click()
      await check('guide')
      assert.deepEqual(small, [])
      await context.close()
    }
  },

  /** Somebody can put the mouse aside and go on with a finger. A running game keeps its size, and the bar and its buttons stay above it. */
  async scalePointer({ base }) {
    for (const touchable of [true, false]) {
      // No browser lets a test change its pointers, so these questions are put as others that it does.
      const point = (touchable: boolean, now: 'mouse' | 'finger') => ({ contrast: touchable ? 'more' : 'no-preference', reducedMotion: now === 'finger' ? 'reduce' : 'no-preference' }) as const
      const context = await newContext({ viewport: { width: 1280, height: 800 }, ...point(touchable, 'mouse') })
      await context.addInitScript(() => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', scale: 75 })))
      await context.route(/\/app\.(css|js)$/, async route => {
        const answer = await route.fetch()
        const body = (await answer.text()).replace(/\(any-pointer:\s*coarse\)/g, '(prefers-contrast: more)')
          .replace(/\(pointer:\s*coarse\)/g, '(prefers-reduced-motion: reduce)').replace(/\(pointer:\s*fine\)/g, '(prefers-reduced-motion: no-preference)')
        await route.fulfill({ contentType: answer.headers()['content-type']!, body })
      })
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      await page.goto(base)
      await page.locator('h1').waitFor()
      await createParty(page, 'Signal')
      await button(page, 'Launch').click()
      await playing(page)
      const body = game(page).locator('body')
      const size = async () => [await page.locator('iframe').boundingBox(), await body.evaluate(() => [innerWidth, innerHeight])]
      const before = await size(), bar = touchable ? 48 : 36
      assert.deepEqual(before, [{ x: 0, y: bar, width: 1280, height: 800 - bar }, [1280, 800 - bar]])
      await body.evaluate(() => addEventListener('resize', () => { document.body.dataset.resized = 'true' }))
      const heights = async (where: string) => {
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))))
        assert.deepEqual(await size(), before, where)
        assert.equal(await body.getAttribute('data-resized'), null, 'no resize ' + where)
        assert.equal(await page.locator('.matchbar').evaluate(node => node.getBoundingClientRect().height), bar, where)
        const high: number[] = []
        for (const part of await page.locator('.matchbar button').all()) {
          const { y, height } = (await part.boundingBox())!
          assert.ok(y >= 0 && y + height <= bar, `${await part.textContent()} ends at ${y + height} in a bar of ${bar} ${where}`)
          high.push(height)
        }
        assert.ok(high.length > 1)
        // From its first line on, all of the game answers.
        assert.ok(await page.evaluate(y => Array.from({ length: 128 }, (_, i) => document.elementFromPoint(i * 10 + 5, y)).every(at => at?.tagName === 'IFRAME'), bar + 0.5), 'nothing lies over the game ' + where)
        return high
      }
      const first = await heights('with the mouse')
      if (touchable) assert.ok(first.every(height => height >= 44), 'room for a finger before it is there')
      for (const now of ['finger', 'mouse', 'finger'] as const) {
        await page.emulateMedia(point(true, now))
        // The page itself does follow the pointer.
        await page.waitForFunction(wanted => getComputedStyle(document.documentElement).getPropertyValue('--control').includes('44px') === wanted, now === 'finger')
        assert.deepEqual(await heights(`with the ${now}, ${touchable ? 'touchable' : 'not touchable'} at first`), first)
      }
      await button(page, 'End match').click()
      await button(page, 'End for everyone?').click()
      await page.locator('iframe').waitFor({ state: 'detached' })
      await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--bar') === '48px')
      await context.close()
    }
  },

  /** With the colors of the system every ground is the same. What is chosen still shows, and the focus is something else. */
  async scaleForced() {
    const { base } = await serve(4, 'guides')
    const context = await newContext({ viewport: { width: 1280, height: 800 }, forcedColors: 'active' })
    await context.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      await route.fulfill({ json: { ...catalog, games: [...catalog.games, ...invented] } })
    })
    const page = await context.newPage(), own = keyboard(page)
    page.setDefaultTimeout(8000)
    await page.goto(base)
    await page.locator('h1').waitFor()
    if (!await page.evaluate(() => matchMedia('(forced-colors: active)').matches)) {
      console.log(`SKIP  ${engine} forces no colors.`)
      return
    }
    /** A line inside the edge, and the line around it that only the focus brings. */
    const lines = (part: Locator) => part.evaluate(node => {
      const inner = getComputedStyle(node, '::after'), { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(node)
      return { chosen: inner.content !== 'none' && inner.borderTopStyle === 'solid' && parseFloat(inner.borderTopWidth) >= 1, focus: outlineStyle !== 'none' && parseFloat(outlineWidth) >= 1 && parseFloat(outlineOffset) >= 0 }
    })
    /** A mark that stands out from the ground of the page. */
    const marked = (part: Locator, side: '::before' | '::after') => part.evaluate((node, side) => {
      const probe = document.body.appendChild(document.createElement('i'))
      probe.style.background = 'Canvas'
      const ground = getComputedStyle(probe).backgroundColor, { content, backgroundColor } = getComputedStyle(node, side)
      probe.remove()
      return content !== 'none' && backgroundColor !== ground && backgroundColor !== 'rgba(0, 0, 0, 0)'
    }, side)
    await button(page, /^Explore/).first().click()
    await marked(page.locator('.tabs [aria-current]'), '::after').then(seen => assert.ok(seen, 'the tab'))
    const steps = page.locator('.steps').first().locator('label')
    await steps.nth(2).click()
    assert.ok((await lines(steps.nth(2).locator('input + span'))).chosen, 'the chosen step')
    assert.equal((await lines(steps.nth(1).locator('input + span'))).chosen, false)

    await page.locator('.rail .settings').click()
    await marked(page.locator('.rail [aria-current]'), '::before').then(seen => assert.ok(seen, 'the page in the menu'))
    const automatic = button(page, 'Automatic (100%)')
    await own.reach('Automatic (100%)')
    assert.deepEqual(await lines(automatic), { chosen: true, focus: true })
    await own.back('Larger')
    assert.deepEqual(await lines(automatic), { chosen: true, focus: false })
    // The same size by hand says the same number.
    await own.press('Enter')
    await own.back('Smaller')
    await own.press('Enter')
    await page.getByRole('group', { name: 'Interface size' }).getByText('100%', { exact: true }).waitFor()
    assert.deepEqual(await lines(automatic), { chosen: false, focus: false })
    await own.reach('Automatic (100%)')
    assert.deepEqual(await lines(automatic), { chosen: false, focus: true })
    const theme = (name: string) => page.locator('.segments label', { hasText: name }).locator('input + span')
    await page.getByRole('radio', { name: 'System' }).focus()
    await own.press('ArrowRight')
    assert.deepEqual(await lines(theme('Light')), { chosen: true, focus: true })
    assert.deepEqual(await lines(theme('Dark')), { chosen: false, focus: false })

    await button(page, 'Controls and mouse').click()
    await marked(page.locator('.sections nav [aria-current]').last(), '::before').then(seen => assert.ok(seen, 'the game in the list'))
    await enterName(page, 'Noor')
    await createParty(page, 'Signal')
    await button(page, /^Change (game or )?map$/).click()
    const choices = page.getByRole('dialog').locator('.choice')
    assert.equal((await lines(choices.filter({ has: page.locator(':checked') }))).chosen, true)
    assert.equal((await lines(choices.filter({ hasNot: page.locator(':checked') }).first())).chosen, false)
  },

  /** The guide and its own window have the size of the lobby. It takes the place of the page as soon as both are too large to stand side by side. */
  async scaleGuide() {
    const host = await serve(4, 'guides'), context = await newContext({ screen: { width: 3840, height: 1600 }, viewport: { width: 1600, height: 900 } })
    const page = await context.newPage(), other = await context.newPage()
    for (const one of [page, other]) {
      one.setDefaultTimeout(8000)
      one.on('pageerror', error => { failed = true; console.error('FAIL  scaleGuide', error.message) })
      await one.goto(host.base)
      await one.locator('h1').waitFor()
    }
    await page.bringToFront()
    const choose = (scale?: number) => other.evaluate(scale => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Noor', scale, documents: { place: 'side' } })), scale)
    const panel = guideOf(page)
    const stands = (at: string, wide: number) => page.waitForFunction(([at, wide]) => { const node = document.querySelector<HTMLElement>('.documents')!; return node.dataset.at === at && Math.round(node.getBoundingClientRect().width) === wide }, [at, wide] as const)
    await choose()
    await button(await openGame(page, 'Signal'), 'Guide').click()
    // At 135% it takes 40% of what is beside the menu.
    await stands('side', 599)
    assert.equal(await page.locator('.content').evaluate(node => node.checkVisibility({ visibilityProperty: true })), true)
    await choose(150)
    await stands('page', 1486)
    assert.equal(await page.locator('.content').evaluate(node => node.checkVisibility({ visibilityProperty: true })), false)
    await choose(75)
    await stands('side', 617)
    await choose()
    await stands('side', 599)
    const [own] = await Promise.all([page.waitForEvent('popup'), button(panel, 'Own window').click()])
    await heading(own, 'Signal guide').waitFor()
    // It suits the screen it is on, as far as its own window has room.
    const fits = (wanted?: number) => own.waitForFunction(wanted => {
      const automatic = Math.round((1 + (Math.min(screen.width, screen.height) - 864) / 2100) * 20) * 5
      const room = Math.max(100, Math.floor(20 * Math.min(innerWidth / 320, innerHeight / 360)) * 5)
      return Math.abs(parseFloat(getComputedStyle(document.documentElement).fontSize) - 0.16 * Math.min(room, wanted ?? Math.min(160, Math.max(100, automatic)))) < 0.01
    }, wanted)
    await fits()
    await choose(120)
    await fits(120)
    await own.reload()
    await heading(own, 'Signal guide').waitFor()
    await fits(120)
  },

  /** What somebody reads and what they press stand out on every page, in both themes. */
  async contrast() {
    const { base } = await serve(4, 'guides')
    for (const theme of ['light', 'dark'] as const) {
      const context = await newContext({ viewport: { width: 1280, height: 800 }, colorScheme: theme })
      await context.addInitScript('globalThis.__name = value => value')
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      await page.goto(base)
      await page.locator('h1').waitFor()
      const check = async (where: string) => {
        const { faults, read, edges } = await page.evaluate(() => {
          type Color = [number, number, number, number]
          const pen = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!
          const known = new Map<string, Color>()
          const color = (text: string): Color => known.get(text) ?? (() => {
            pen.clearRect(0, 0, 1, 1)
            pen.fillStyle = text
            pen.fillRect(0, 0, 1, 1)
            const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data
            known.set(text, [r!, g!, b!, a! / 255])
            return known.get(text)!
          })()
          const over = (top: Color, below: Color): Color => [0, 1, 2].map(i => top[i]! * top[3] + below[i]! * (1 - top[3])).concat(1) as Color
          const light = (from: Color) => {
            const [r, g, b] = from.map(value => (value / 255) <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4)
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
          }
          const ratio = (a: Color, b: Color) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05) }
          const ground = (node: Element | null): Color => node ? over(color(getComputedStyle(node).backgroundColor), ground(node.parentElement)) : [255, 255, 255, 1]
          const faults: string[] = []
          const probe = document.body.appendChild(document.createElement('i')), of = (name: string) => { probe.style.color = `var(${name})`; return color(getComputedStyle(probe).color) }
          const surfaces = ['--chrome', '--surface', '--card', '--hover', '--press', '--tint', '--bad-tint'].map(name => [name, of(name)] as const)
          // The veil lies on the frame, a page or a card.
          for (const name of ['--chrome', '--surface', '--card']) surfaces.push(['--veil on ' + name, over(of('--veil'), of(name))])
          for (const [name, least] of [['--text', 7], ['--dim', 5.5], ['--edge', 3]] as const) for (const [on, surface] of surfaces) {
            const found = ratio(of(name), surface)
            if (found < least) faults.push(`${name} on ${on}: ${found.toFixed(2)}`)
          }
          const body = of('--text')
          probe.remove()
          const scope = document.querySelector('dialog[open]') ?? document.body
          let read = 0, edges = 0
          for (const node of scope.querySelectorAll<HTMLElement>('*')) {
            if (!node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || node.closest(':disabled, svg') || node.getBoundingClientRect().width < 2) continue
            const style = getComputedStyle(node), words = [...node.childNodes].some(child => child.nodeType === 3 && child.textContent!.trim()) || node.matches('input.field, select')
            if (words) {
              const ink = color(style.color), least = String(ink) === String(body) ? 7 : 5.5, found = ratio(ink, ground(node))
              read++
              if (found < least) faults.push(`${node.className} "${node.textContent!.slice(0, 30)}": ${found.toFixed(2)}`)
            }
            if (node.matches('input.field')) {
              const found = ratio(color(getComputedStyle(node, '::placeholder').color), ground(node))
              if (found < 5.5) faults.push(`the placeholder of ${node.id}: ${found.toFixed(2)}`)
            }
            if (node.matches('.button:not(.quiet), .field, .switch, .segments, .segments :checked + span, .steps span:not(.sr), .chips button:not(.reset)')) {
              const around = ground(node.parentElement), edge = over(color(style.borderTopColor), ground(node))
              edges++
              if (ratio(edge, around) < 3) faults.push(`the edge of ${node.className} "${node.textContent!.slice(0, 30)}": ${ratio(edge, around).toFixed(2)}`)
            }
          }
          return { faults, read, edges }
        })
        assert.deepEqual(faults, [], `${where}, ${theme}`)
        assert.ok(read > 5 && edges > 0, `${read} texts and ${edges} edges ${where}`)
      }
      await page.locator('.rail .settings').click()
      await check('settings')
      await button(page, 'Controls and mouse').click()
      await check('controls')
      await button(page, 'Game settings').click()
      await check('the settings of a game')
      await button(page, 'Downloads').click()
      await page.getByRole('button', { name: /^Maps in / }).first().click()
      await check('downloads')
      await page.locator('.rail .games').click()
      await check('library')
      await openGame(page)
      await check('an open game')
      await enterName(page, 'Noor')
      await check('the start of a party')
      await createParty(page, 'Signal')
      await heading(page, 'Your party').waitFor()
      await check('party')
      await openMaps(page, theme)
      await check('the list of maps')
      await page.keyboard.press('Escape')
      await button(await openGame(page, 'Signal'), 'Guide').click()
      await guideOf(page).waitFor()
      await check('guide')
      await context.close()
    }
  },

  /** The app keeps things itself and records only after a choice. The real file has tests of its own, so this page plays its part. */
  async remembers({ base }) {
    const context = await newContext()
    await context.addInitScript('globalThis.__name = value => value')
    await context.addInitScript(() => {
      type Kept = { entries: Record<string, string>; history: boolean; older: boolean; trouble: boolean; refuse?: boolean; partly?: boolean; clears?: number }
      if (window !== top) return
      const read = (): Kept => JSON.parse(sessionStorage.getItem('app') ?? '{"entries":{},"history":false,"older":true,"trouble":false}')
      const keep = (patch: Partial<Kept>) => sessionStorage.setItem('app', JSON.stringify({ ...read(), ...patch }))
      Object.assign(window, { read, keep, gamelobby: {
        platform: 'win32', version: 'test', sharing: async () => ({ on: false, addresses: [], port: null, error: null }), onSharing: () => () => {},
        setTheme() {}, setBar() {}, setPlaying() {}, leaveHost: async () => {},
        saved: {
          read,
          write(changes: Record<string, string | null>, older: boolean) {
            const { entries, history, refuse } = read()
            if (refuse) return false
            for (const [key, text] of Object.entries(changes)) {
              if (text === null) delete entries[key]
              else if (key.startsWith('gamelobby.round.') && !history && !older) return false
              else entries[key] = text
            }
            keep({ entries, ...older && { older: false } })
            return true
          },
          keepHistory(on: boolean) { const { refuse } = read(); keep({ history: on && !refuse }); return !refuse },
          async clearHistory() {
            const { entries, partly, clears = 0 } = read()
            keep({ entries: Object.fromEntries(Object.entries(entries).filter(([key]) => !key.startsWith('gamelobby.round.'))), older: false, clears: clears + 1 })
            return !partly
          }
        }
      } })
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failed = true; console.error('FAIL  remembers', error.message) })
    const app = (patch?: object) => page.evaluate(patch => {
      const main = window as unknown as { read(): { entries: Record<string, string>; history: boolean; clears?: number }; keep(patch: object): void }
      if (patch) main.keep(patch)
      return main.read()
    }, patch)
    const offer = page.getByText('Open History to save future results on this computer.')
    const off = page.getByRole('alert').filter({ hasText: 'History is off. You can turn it on in History.' })
    const record = page.getByRole('switch', { name: 'Keep a history' })
    const rounds = page.locator('.rounds li'), old = page.getByText('Data from earlier versions'), gone = page.getByRole('status').filter({ hasText: 'History and old data are cleared.' })
    const round = async () => {
      await page.getByRole('button', { name: /^(Launch|Rematch)$/ }).click()
      await playing(page)
      for (let tap = 0; tap < 3; tap++) await game(page).getByText('Tap').click()
      await button(page, 'Rematch').waitFor()
    }
    await page.goto(base)
    await enterName(page, 'Noor')
    assert.equal(await page.getByRole('alert').count(), 0, 'a new player gets no message')
    assert.equal(await page.evaluate(() => Object.keys(localStorage).length), 0, 'nothing goes to the address of the page')
    await createParty(page, 'Signal')
    await round()
    await offer.waitFor()
    // It belongs to that result, not to the next party's.
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await createParty(page, 'Signal')
    assert.equal(await offer.count(), 0)
    await round()
    assert.equal(await offer.count(), 0, 'it is said once')
    await button(page, 'History').click()
    assert.deepEqual([await record.isChecked(), await rounds.count(), await old.count(), await gone.count()], [false, 0, 1, 0])
    await record.check()
    await toPage(page, 'party')
    await round()
    assert.equal(await offer.count(), 0)
    await button(page, 'History').click()
    await rounds.waitFor()
    assert.deepEqual([await old.count(), await page.getByText('Clearing also removes any settings from earlier versions').count()], [0, 1])

    // The app does not answer as it should. Off holds, and the page says that it was not saved.
    await app({ refuse: true })
    await record.click()
    await page.getByRole('alert').filter({ hasText: 'stays off until you close' }).waitFor()
    assert.equal(await record.isChecked(), false)
    await record.click()
    await page.getByRole('alert').filter({ hasText: 'this computer refuses to save it' }).waitFor()
    assert.equal(await record.isChecked(), false)
    await app({ refuse: false, partly: true })
    await button(page, 'Clear history').click()
    await button(page, 'Clear all?').click()
    await page.getByRole('alert').filter({ hasText: 'could not be removed yet' }).waitFor()
    assert.equal(await rounds.count(), 0)
    // The list is empty, but there is still a way to try again.
    const again = async () => { await button(page, 'Clear old data').click(); await button(page, 'Clear old data?').click() }
    await old.waitFor()
    assert.equal((await app()).clears, 1)
    // The next message has to come from the next failure.
    await page.getByRole('alert').filter({ hasText: 'could not be removed yet' }).getByRole('button', { name: 'Dismiss' }).click()
    assert.equal(await page.getByRole('alert').count(), 0)
    await again()
    await page.getByRole('alert').filter({ hasText: 'could not be removed yet' }).waitFor()
    assert.deepEqual([await old.count(), await gone.count(), (await app()).clears], [1, 0, 2])
    await app({ partly: false })
    await again()
    await gone.waitFor()
    // The warning about settings stays beside the button, and one answer clears once.
    assert.equal(await page.getByText('any of their settings it hasn\'t imported yet').count(), 1)
    await button(page, 'Clear old data').click()
    await button(page, 'Clear old data?').waitFor()
    assert.equal((await app()).clears, 3)
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.equal(await record.isChecked(), false)
    // An earlier version can run again at any time, so the way stays.
    await button(page, 'Games').click()
    await button(page, 'History').click()
    assert.deepEqual([await old.count(), await gone.count()], [1, 0])

    // An earlier version left things under this address. They come along, but they are no choice.
    const last = { at: 1000, game: 'Relay', map: 'Old map', outcome: 'won', score: 7, stats: [] }
    await page.evaluate(last => {
      localStorage.setItem('gamelobby.round.1000.a', JSON.stringify(last))
      localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Old name', theme: 'dark', games: {} }))
    }, last)
    await app({ entries: {}, history: false, older: true })
    await page.reload()
    await off.waitFor()
    await button(page, 'Party').click()
    assert.equal(await page.getByLabel('Your name').inputValue(), 'Old name')
    assert.equal(await page.evaluate(() => Object.keys(localStorage).length), 0)
    await button(page, 'History').click()
    await rounds.filter({ hasText: 'Old map' }).waitFor()
    await page.getByText('Clearing also removes any settings from earlier versions').waitFor()
    assert.equal(await old.count(), 0, 'one way to clear is enough')
    assert.equal(await record.isChecked(), false)
    await page.reload()
    await page.locator('h1').waitFor()
    assert.equal(await off.count(), 0, 'and it is said once')
    await app({ trouble: true })
    await page.reload()
    await page.getByRole('alert').filter({ hasText: 'could not be read' }).waitFor()
  },

  /** A player who was away when the round began has nothing to remember. */
  async absent({ create }) {
    const host = await create('Pim')
    const guest = await (await newContext()).newPage()
    let away = false
    let missing = true
    await guest.routeWebSocket('**/ws*', socket => {
      if (away) return void socket.close()
      const server = socket.connectToServer()
      server.onMessage(message => {
        if (typeof message === 'string' && JSON.parse(message).room?.phase === 'playing' && missing) {
          away = true
          void socket.close()
        } else socket.send(message)
      })
    })
    await guest.goto(await host.getByLabel('Invite link').inputValue())
    await enterName(guest, 'Jet')
    await button(guest, 'Join party').click()
    await heading(guest, "Pim's party").waitFor()
    await button(host, 'Launch').click()
    await playing(host)
    for (let tap = 0; tap < 3; tap++) await game(host).getByText('Tap').click()
    await heading(host, 'You win').waitFor()
    missing = away = false
    await heading(guest, 'Pim wins').waitFor({ timeout: 15_000 })
    await button(guest, 'History').click()
    assert.equal(await guest.locator('.rounds li').count(), 0, 'a round that never started here is not a loss')
  },

  /** What goes wrong for someone who is here for the first time. */
  async first({ base, open, create }) {
    const cut = await open('', base + '#join=ABC')
    await cut.getByRole('alert').filter({ hasText: 'This invitation is incomplete.' }).waitFor()
    assert.equal(new URL(cut.url()).hash, '')
    await cut.evaluate(() => { location.hash = '#join=ABCDEFGH' })
    await heading(cut, 'You are invited').waitFor()
    await cut.evaluate(() => { location.hash = '#join=ABC' })
    await heading(cut, 'Party').waitFor()
    await cut.getByRole('alert').filter({ hasText: 'This invitation is incomplete.' }).waitFor()
    await cut.evaluate(() => { location.hash = '#join=ABCDEFGH' })
    // The page before this one asks for a name too.
    await heading(cut, 'You are invited').waitFor()
    await enterName(cut, 'Fee')
    await button(cut, 'Join party').click()
    await cut.getByRole('alert').filter({ hasText: 'This party is no longer there.' }).waitFor()

    const host = await create('Ada')
    const link = await host.getByLabel('Invite link').inputValue()
    // A phone, as far as the page can tell. This host has one game, so its needs are known before joining.
    const phone = await open()
    await phone.addInitScript(() => {
      window.matchMedia = query => ({ matches: query === '(any-pointer: coarse)', addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList
    })
    await phone.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      const games = catalog.games.filter((game: { id: string }) => game.id === 'signal').map((game: object) => ({ ...game, inputs: ['keyboard-mouse'] }))
      await route.fulfill({ json: { ...catalog, games } })
    })
    await phone.goto('about:blank')
    await phone.goto(link)
    const caution = phone.getByText('Signal needs a keyboard and mouse. This device may not have one.')
    await caution.waitFor()
    await enterName(phone, 'Teun')
    await button(phone, 'Join party').click()
    await heading(phone, "Ada's party").waitFor()
    await caution.waitFor()

    // Only one computer cannot load the game. It learns why, the others only who, and the party goes on.
    const refuse = async (advice: string) => {
      await button(host, 'Launch').click()
      await phone.getByRole('alert').filter({ hasText: advice }).waitFor()
      await host.getByText('Teun could not load the game.').waitFor()
      assert.equal(await host.getByRole('alert').filter({ hasText: 'Signal' }).count(), 0)
    }
    await phone.evaluate(() => {
      HTMLCanvasElement.prototype.getContext = () => { document.body.dataset.drawn = 'true'; return null }
    })
    await phone.route(/\/files\//, route => route.abort())
    await refuse('Signal did not finish downloading. Check your connection and try again.')
    await phone.unroute(/\/files\//)
    await phone.route(/\/files\//, async route => {
      const body = await (await route.fetch()).body()
      body[0]! ^= 1
      await route.fulfill({ body })
    })
    await refuse('GameLobby could not verify the files for Signal. Try again. If it keeps happening, ask the host to check the build.')
    await phone.unroute(/\/files\//)
    // As text, because the test runner adds helpers to a nested function that no page has.
    await phone.addInitScript('if (self !== top) globalThis.beforeSettings = session => session.failed()')
    await refuse('Signal could not start on this device. Try again, or use another browser.')
    assert.equal(await phone.evaluate(() => document.body.dataset.drawn), undefined, 'the lobby never draws to guess at a problem')
    // A press that starts in time answers the question, however late it ends.
    await button(phone, 'Leave').click()
    await button(phone, 'Leave the party?').hover()
    await phone.waitForTimeout(2500)
    await phone.mouse.down()
    await phone.waitForTimeout(2200)
    await phone.mouse.up()
    await host.locator('.members .name', { hasText: 'Teun' }).waitFor({ state: 'detached' })

    const guest = await invite(host, 'Mo')
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    // A double-click and Escape both leave the round alone. The question would withdraw by itself only after four seconds.
    const soon = { timeout: 2000 }
    await button(host, 'End match').dblclick()
    await button(host, 'End for everyone?').waitFor()
    await host.keyboard.press('Escape')
    await button(host, 'End match').waitFor(soon)
    await host.keyboard.press('Enter')
    assert.equal(await host.locator('iframe').count(), 1)
    await button(guest, 'Leave').click()
    await button(guest, 'Leave the party?').waitFor()
    await button(guest, 'Preferences').focus()
    await button(guest, 'Leave').waitFor(soon)
    await button(guest, 'Leave').click()
    await guest.locator('.matchbar h1').click()
    await button(guest, 'Leave').waitFor(soon)
    // The press that withdraws a question still reaches what it was meant for.
    await button(guest, 'Leave').click()
    await button(guest, 'Preferences').click()
    await guest.getByRole('complementary', { name: 'Preferences' }).waitFor(soon)
    await button(guest, 'Leave').waitFor(soon)
    await button(guest, 'Close').click()
    // Also when the question runs out of time during the press.
    await button(guest, 'Leave').click()
    const target = (await button(guest, 'Preferences').boundingBox())!
    await guest.mouse.move(target.x + target.width / 2, target.y + target.height / 2)
    await guest.waitForTimeout(2500)
    await button(guest, 'Leave the party?').waitFor()
    await guest.mouse.down()
    await guest.waitForTimeout(2200)
    await guest.mouse.up()
    await guest.getByRole('complementary', { name: 'Preferences' }).waitFor(soon)
    await button(guest, 'Leave').waitFor(soon)
    await button(guest, 'Close').click()

    // The browser asks before a reload ends the round here. After that only the next round is open.
    const asked: string[] = []
    let stay = true
    guest.on('dialog', dialog => { asked.push(dialog.type()); void (stay ? dialog.dismiss() : dialog.accept()) })
    // So does this page for another invitation, or for Back to an earlier one.
    const own = guest.url()
    await guest.evaluate(() => { setTimeout(() => { location.hash = '#join=ABCDEFGH' }) })
    for (let i = 0; i < 50 && (guest.url() !== own || !asked.length); i++) await guest.waitForTimeout(100)
    assert.deepEqual(asked, ['confirm'])
    await guest.evaluate(() => { setTimeout(() => location.reload()) })
    for (let i = 0; i < 50 && asked.length < 2; i++) await guest.waitForTimeout(100)
    assert.deepEqual(asked, ['confirm', 'beforeunload'])
    await guest.waitForTimeout(300)
    assert.equal(await guest.locator('iframe').count(), 1)
    stay = false
    // Not from the page itself: Firefox drops that after somebody chose to stay.
    await guest.reload()
    await heading(guest, 'You are invited').waitFor()
    await button(guest, 'Join party').click()
    await guest.getByRole('status').filter({ hasText: 'A round is in progress.' }).waitFor()
    await button(host, 'End match').focus()
    await host.keyboard.press('Space')
    await button(host, 'End for everyone?').waitFor()
    await host.waitForTimeout(2500)
    await host.keyboard.down('Space')
    await host.waitForTimeout(2200)
    await host.keyboard.up('Space')
    await heading(host, 'Your party').waitFor()
    // The page kept asking, so nobody has to press Join again.
    await heading(guest, "Ada's party").waitFor()
    await guest.reload()
    assert.equal(asked.length, 3, 'nothing asks between rounds')
  },

  /** Finds a game among many, keeps it close, and brings it here ahead of the party. Invented games stand beside the two that play. */
  async library({ base }) {
    const context = await newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failed = true; console.error('FAIL  library', error.message) })
    await context.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      await route.fulfill({ json: { ...catalog, games: [...catalog.games, ...invented] } })
    })
    await page.goto(base)
    await heading(page, 'Games').waitFor()
    const tab = (name: string) => page.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: new RegExp(`^${name}`) })
    const shown = () => page.locator('.game h3').allTextContents()
    const status = (text: string | RegExp) => page.locator('.bar [role=status]').filter({ hasText: text }).waitFor()
    const search = page.getByLabel('Search games')
    const opened = page.locator('.documents'), close = () => button(opened, 'Close').click()
    const focusOn = (text: string) => page.waitForFunction(text => document.activeElement?.textContent === text, text)

    // Words on the first tab lead to the list, and the slash key to the words.
    await page.keyboard.press('/')
    await page.keyboard.type('cairn')
    assert.equal(await tab('Explore').getAttribute('aria-current'), 'true')
    await status('1 of 74 games')
    assert.deepEqual(await shown(), ['Cairn'])
    await button(page, 'Remove “cairn”').click()
    await status('74 games')

    // Filters add up, say how many games each leaves, and stay while the player looks elsewhere.
    const filters = page.getByRole('complementary', { name: 'Filters' })
    await page.locator('.game').last().scrollIntoViewIfNeeded()
    const { y } = (await filters.boundingBox())!
    assert.ok(y >= 0 && y < 100, 'the filters stay beside the end of the list')
    const puzzle = filters.locator('.check', { hasText: 'Puzzle' })
    const count = Number(await puzzle.locator('small').textContent())
    await puzzle.getByRole('checkbox').check()
    await status(`${count} of 74 games`)
    await filters.getByRole('radio', { name: '4 players', exact: true }).check()
    const both = (await shown()).length
    assert.ok(both > 0 && both <= count)
    await button(page, 'History').click()
    await button(page, 'Games').click()
    assert.equal((await shown()).length, both)
    await search.fill('zzz')
    await heading(page, 'No game fits all of this').waitFor()
    await page.getByRole('button', { name: /^Without “zzz”/ }).click()
    assert.equal((await shown()).length, both)
    await button(page, 'Clear all filters').click()
    await status('74 games')
    const byName = await shown()
    assert.deepEqual(byName, [...byName].sort((a, b) => a.localeCompare(b)), 'the list starts in the order of the names')
    await page.getByLabel('Sort by').selectOption({ label: 'Download' })
    const first = (await shown())[0]
    assert.notEqual(first, byName[0])
    await button(page, 'Ascending').click()
    await button(page, 'Descending').waitFor()
    assert.notEqual((await shown())[0], first, 'the button turns the order around')
    // A game that does not say what it runs on is no answer, and no secret either.
    await filters.getByRole('checkbox', { name: /^Windows/ }).check()
    const said = (await shown()).length
    const silent = Number(/^(\d+) more/.exec(await page.locator('.silent').innerText())![1])
    await button(page, 'Show').click()
    await status(new RegExp(`^${said + silent} `))
    assert.equal((await shown()).length, said + silent)
    await button(page, 'Leave out').click()
    await status(`${said} of 74 games`)
    await button(page, 'Clear all filters').click()

    // A favorite is there after a restart of the page.
    await page.getByRole('button', { name: 'Favorite Kiln', exact: true }).click()
    await tab('Favorites').getByText('1', { exact: true }).waitFor()
    await page.reload()
    await tab('Favorites').click()
    await page.locator('.game h3').waitFor()
    assert.deepEqual(await shown(), ['Kiln'])
    // The last one leaves under the keyboard, which goes on with what is there instead.
    await page.getByRole('button', { name: 'Favorite Kiln', exact: true }).press('Enter')
    await heading(page, 'No favorites yet').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Explore games')

    // On the first page nothing moves while the player looks at it. It is sorted again for the next visit.
    const shelf = (name: string) => page.getByRole('region', { name, exact: true })
    await tab('Home').click()
    const fresh = shelf('New').locator('.game').first(), title2 = (await fresh.locator('h3').textContent())!
    // A press anywhere on a card opens its game, also on one of the facts.
    await fresh.locator('.fact').first().click()
    await opened.getByRole('button', { name: 'Create party', exact: true }).first().waitFor()
    await close()
    await focusOn(title2)
    await fresh.locator('.star').press('Enter')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), `Favorite ${title2}`)
    assert.equal(await fresh.locator('h3').textContent(), title2)
    assert.equal(await shelf('Favorites').count(), 0)
    await tab('Explore').click()
    await tab('Home').click()
    await shelf('Favorites').getByText(title2, { exact: true }).waitFor()
    assert.equal(await shelf('New').getByText(title2, { exact: true }).count(), 0, 'no game stands there twice')

    // One map ahead, then the rest. What is here shows up under Installed, and can go again.
    await tab('Installed').click()
    await heading(page, 'Nothing on this device yet').waitFor()
    const held = (name: string) => page.getByRole('list', { name: 'Maps in Signal' }).locator('.map', { hasText: name }).locator('.size.here')
    await tab('Explore').click()
    const title = page.locator('.game', { hasText: 'Signal' }).first().locator('h3 button')
    await title.click()
    await button(page, 'Panel').click()
    await button(page, 'Download Relay').press('Enter')
    await held('Relay').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Play Relay', 'the keyboard stays with the map')
    assert.equal(await held('Double').count(), 0)
    await page.getByRole('button', { name: /^Download the rest/ }).click()
    await held('Double').waitFor()
    assert.equal(await page.getByRole('button', { name: /^Download the rest/ }).count(), 0, 'nothing is left to download')
    await close()
    await tab('Installed').click()
    assert.deepEqual(await shown(), ['Signal'])
    assert.match(await page.getByRole('region', { name: 'Storage' }).innerText(), /\d.* on this device/)
    const size = page.locator('.game', { hasText: 'Signal' }).locator('.fact.size')
    assert.match(await size.locator('.sr').textContent() ?? '', /^Ready to play, /, 'the check mark has words')
    await title.click()
    // What is here shows without a word from the host.
    await page.route('**/cores.json', () => {})
    await button(page, 'Remove Double').click()
    await button(page, 'Remove?').click()
    await held('Double').waitFor({ state: 'detached' })
    await page.reload()
    await tab('Installed').click()
    await page.locator('.tabs button', { hasText: /^Installed1$/ }).waitFor()
    await title.click()
    await page.unroute('**/cores.json')
    await held('Relay').waitFor()
    // The game is ready on the map it starts on. Somebody who wants the other map still has to download it.
    await close()
    assert.match(await size.getAttribute('title') ?? '', /^Ready to play, 1 of 2 maps, /)
    await search.fill('double')
    await page.locator('.game').getByText('starts on Double').waitFor()
    assert.match(await size.getAttribute('title') ?? '', /^Partly on this device, /)
    await title.click()
    const starts = page.getByText('Starts on Double.', { exact: true })
    await starts.waitFor()
    // It stays that way beside a search for something else.
    await search.fill('cairn')
    await status('0 of 1 game')
    await starts.waitFor()
    await close()
    await search.fill('')
    await title.click()

    // Removing a game in one window ends a download of its maps in another.
    const other = await context.newPage()
    await other.goto(base)
    await other.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: /^Explore/ }).click()
    await openGame(other, 'Signal')
    await other.route('**/files/**', () => {}) // The answer never comes.
    await button(other, 'Download Double').click()
    await button(other, 'Cancel the Double download').waitFor()
    // Another map that goes there says nothing about this one.
    // A page from an older version says less.
    await page.evaluate(() => { for (const word of ['signal/relay', null]) new BroadcastChannel('gamelobby.files').postMessage(word) })
    await other.waitForTimeout(300)
    assert.equal(await button(other, 'Cancel the Double download').count(), 1)
    await page.evaluate(() => new BroadcastChannel('gamelobby.files').postMessage('signal/double'))
    await button(other, 'Download Double').waitFor()
    await other.getByRole('button', { name: /^Download the rest/ }).click()
    await button(other, 'Cancel the Signal download').waitFor()
    // Relay is here already, so this download does not bring it back.
    await page.evaluate(() => new BroadcastChannel('gamelobby.files').postMessage('signal/relay'))
    await other.waitForTimeout(300)
    assert.equal(await button(other, 'Cancel the Signal download').count(), 1)
    // Files that stay are no reason to stop it either.
    await page.evaluate(() => {
      const files = IDBObjectStore.prototype as IDBObjectStore & { kept?: PropertyDescriptorMap }
      files.kept = Object.getOwnPropertyDescriptors(files)
      files.delete = files.clear = function (this: IDBObjectStore) { try { this.transaction.abort() } catch { /* Once is enough. */ } return this.count.bind(this) as never }
    })
    for (const [name, ask, refusal] of [['Remove Signal', 'Remove?', 'could not be removed'], ['Clear game files', 'Clear all?', 'could not be cleared']] as const) {
      // The files of all games belong to the page below.
      if (name === 'Clear game files') await close()
      await button(page, name).click()
      await button(page, ask).click()
      await page.getByRole('alert').filter({ hasText: refusal }).waitFor()
    }
    await other.waitForTimeout(300)
    assert.equal(await button(other, 'Cancel the Signal download').count(), 1)
    await page.evaluate(() => {
      const files = IDBObjectStore.prototype as IDBObjectStore & { kept?: PropertyDescriptorMap }
      Object.defineProperties(files, { delete: files.kept!.delete!, clear: files.kept!.clear! })
    })
    await title.click()
    await button(page, 'Remove Signal').click()
    await button(page, 'Remove?').click()
    await button(other, 'Cancel the Signal download').waitFor({ state: 'detached' })
    await heading(page, 'Nothing on this device yet').waitFor()
    // Its card is gone, so the keyboard goes on with what is there instead.
    await close()
    await focusOn('Explore games')

    // Both windows show the same favorites.
    const liked = (window: Page) => window.getByRole('button', { name: 'Favorite Signal', exact: true }).last()
    await liked(other).click()
    await tab('Favorites').click()
    await page.locator('.game', { hasText: 'Signal' }).waitFor()
    await liked(page).click()
    await other.waitForFunction(() => document.querySelector('[aria-label="Favorite Signal"]')?.getAttribute('aria-pressed') === 'false')
    await other.close()

    // Settings fetches the game alone, and the library a map or everything. Each place offers to try again what failed, with its own name.
    await tab('Explore').click()
    await title.click()
    await page.route('**/files/**', route => route.abort())
    const again = () => button(page, 'Try again: Signal')
    await toDownloads(page)
    await button(page, 'Download Signal').click()
    await again().waitFor()
    await button(page, 'Games').click()
    await title.click()
    await page.getByRole('button', { name: /^Download all/ }).click()
    await again().waitFor()
    await toDownloads(page)
    await button(page, 'Try again: every map in Signal').waitFor()
    assert.equal(await button(page.locator('.content'), 'Try again: Signal').count(), 0)
    await button(page, 'Games').click()
    await title.click()
    await button(page, 'Download Double').click()
    await page.locator('.map', { hasText: 'Double' }).getByRole('alert').filter({ hasText: 'The download did not finish.' }).waitFor()
    await page.getByRole('button', { name: /^Download all/ }).waitFor()
    // Files that are not what this page expects only come right with a new page.
    await page.unroute('**/files/**')
    await page.route('**/files/**', async route => {
      const response = await route.fetch(), body = await response.body()
      body[0]! ^= 1
      await route.fulfill({ status: response.status(), contentType: 'application/octet-stream', body })
    })
    await button(page, 'Download Double').click()
    await page.locator('.map', { hasText: 'Double' }).getByText('The host has other files now. Reload GameLobby and try again.').waitFor()
    // A map that failed here is no business of a party on another map.
    await page.unroute('**/files/**')
    await button(page, 'Play Relay').click()
    await page.locator('.question').getByLabel('Your name').fill('Noor')
    await button(page.locator('.question'), 'Create party').click()
    await heading(page, 'Your party').waitFor()
    await button(page, /^Download now/).waitFor()
    assert.equal(await page.getByText('The download did not finish.').count(), 0)
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()

    // A game starts on the map somebody looked for.
    await button(page, 'Games').click()
    await page.getByRole('searchbox', { name: 'Search games' }).fill('double')
    await title.click()
    await page.getByText('Starts on Double.', { exact: true }).waitFor()
    await page.locator('.game-page').getByRole('button', { name: 'Create party', exact: true }).first().click()
    await page.locator('.stage').getByText('Double', { exact: true }).waitFor()
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()

    // A few games stand on the first tab as they are. Filters from another tab say nothing there.
    await context.unroute('**/catalog.json')
    await context.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      await route.fulfill({ json: { ...catalog, games: [...catalog.games, ...invented.slice(0, 3)] } })
    })
    await page.reload()
    await tab('Explore').click()
    await filters.getByRole('radio', { name: '16 players', exact: true }).check()
    await page.locator('.chips').waitFor()
    await tab('Home').click()
    await page.waitForFunction(() => document.querySelectorAll('.game').length === 5)
    assert.equal(await page.locator('.chips').count(), 0)

    // The only game of a host has the first page for itself, and opens in any of the three places from there. The rest of the library stays within reach.
    await context.unroute('**/catalog.json')
    await context.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      await route.fulfill({ json: { ...catalog, games: catalog.games.slice(0, 1) } })
    })
    await page.reload()
    await page.locator('.library .maps').waitFor()
    assert.equal(await page.locator('.game').count(), 0)
    const places = page.locator('.documents')
    for (const [name, at] of [['Signal', 'side'], ['Page', 'page'], ['Floating', 'window'], ['Panel', 'side']] as const) {
      await button(page.locator('.library'), name).click()
      await places.and(page.locator(`[data-at=${at}]`)).getByRole('list', { name: 'Maps in Signal' }).waitFor()
      await page.keyboard.press('Escape')
      await places.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), name, 'the keyboard returns to the button')
    }
    await page.locator('.library').getByRole('button', { name: 'Favorite Signal', exact: true }).click()
    await tab('Installed').click()
    await heading(page, 'Nothing on this device yet').waitFor()
    for (const name of ['Favorites', 'Explore']) {
      await tab(name).click()
      await page.locator('.game', { hasText: 'Signal' }).waitFor()
    }
    await tab('Home').click()
    await search.fill('sig')
    await page.locator('.game', { hasText: 'Signal' }).waitFor()

    // A browser that keeps nothing says so before and after a download.
    const passing = page.getByText('This browser may keep downloads only until you close this window.')
    await page.waitForFunction(async () => (await indexedDB.databases()).length > 0)
    assert.equal(await passing.count(), 0)
    await page.addInitScript(() => { IDBFactory.prototype.open = () => { throw new DOMException('Blocked', 'SecurityError') } })
    await page.reload()
    await passing.waitFor()
    await button(page, 'Download Double').click()
    await page.locator('.map .size.here').waitFor()
    assert.equal(await passing.count(), 1)
  },

  /** The cards fill every window, and nothing on them is cut off or under something else. */
  async grid({ base }) {
    const columns = { '3840x1552': [5, 10, 3], '2560x1392': [3, 6, 2], '1920x1032': [3, 4, 2], '1366x720': [2, 3, 1], '1200x1552': [2, 2, 1], '390x844': [1, 1, 1], '360x640': [1, 1, 1] }
    await Promise.all(Object.entries(columns).map(async ([size, wanted]) => {
      const [width, height] = size.split('x').map(Number) as [number, number]
      // Phones are for fingers, which need larger buttons.
      const context = await newContext({ viewport: { width, height }, ...width < 500 && { hasTouch: true, ...engine !== 'firefox' && { isMobile: true } } }), page = await context.newPage()
      // One game says nothing about its systems, and one nothing about its controls.
      await withInvented(context, invented.map(game => game.id === 'kiln' ? { ...game, platforms: undefined } : game.id === 'cairn' ? { ...game, inputs: undefined } : game))
      // The compiler of these tests names every function, also inside the page.
      await context.addInitScript('globalThis.__name = value => value')
      for (const [at, scale] of [undefined, 75, 200].entries()) {
        const where = `at ${size}${scale ? `, ${scale}%` : ''}`
        await page.goto(base)
        await heading(page, 'Games').waitFor({ state: 'attached' })
        await page.evaluate(scale => {
          const { scale: old, ...profile } = JSON.parse(localStorage.getItem('gamelobby.profile') ?? '{}')
          localStorage.setItem('gamelobby.profile', JSON.stringify({ name: '', theme: 'dark', fullscreen: true, favorites: ['cairn', 'kiln', 'two-keys'], games: {}, ...profile, ...scale && { scale } }))
        }, scale)
        await page.reload()
        for (const tab of ['Home', 'Explore']) {
          await page.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: new RegExp('^' + tab) }).click()
          await page.locator('.game').first().waitFor()
          const { wide, faults, across, holes } = await page.evaluate(() => {
            const faults: string[] = [], scroll = document.querySelector('.scroll')!
            const cards = [...document.querySelectorAll<HTMLElement>('.game')]
            const inside = (a: DOMRect, b: DOMRect) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1
            for (const card of cards) {
              const name = card.querySelector('h3')!.textContent, frame = card.getBoundingClientRect(), others = [...card.querySelectorAll('.play, .star')].map(part => part.getBoundingClientRect())
              for (const part of card.querySelectorAll('h3, .fact, .mark-icons, .marks, .idea, .play, .star')) {
                if (!part.checkVisibility()) continue
                const box = part.getBoundingClientRect(), row = part.parentElement!.getBoundingClientRect()
                if (!inside(box, frame) || part.matches('.fact, .marks') && !inside(box, row)) faults.push(`${name}: ${part.className || part.tagName} is cut off`)
                if (!part.matches('.play, .star') && others.some(other => box.right > other.left + 1 && other.right > box.left + 1 && box.bottom > other.top + 1 && other.bottom > box.top + 1)) faults.push(`${name}: ${part.className || part.tagName} is under a button`)
              }
              const marks = [...card.querySelectorAll('.marks')], first = marks[0]
              if (first && (Math.abs(first.getBoundingClientRect().left - first.parentElement!.getBoundingClientRect().left) > 1 || getComputedStyle(first).borderLeftWidth !== '0px')) faults.push(`${name}: a gap before ${first.ariaLabel}`)
              const art = card.querySelector('img')!.getBoundingClientRect().width / frame.width
              if (!card.matches('.large') && (art < 0.33 || art > 0.5)) faults.push(`${name}: the picture takes ${art}`)
            }
            // Every row of a section is full, unless the section has less than one row.
            const holes = [...document.querySelectorAll('.home ul.cards')].filter(list => {
              const edge = list.getBoundingClientRect(), all = [...list.children].map(card => card.getBoundingClientRect())
              return new Set(all.map(({ top }) => top)).size > 1 && all.some(box => !all.some(other => other.left > box.left + 1 && other.top < box.bottom - 1 && other.bottom > box.top + 1) && box.right < edge.right - 2)
            }).length
            const top = cards[0]!.offsetTop
            return { wide: Math.max(scroll.scrollWidth - scroll.clientWidth, document.documentElement.scrollWidth - innerWidth), faults, holes, across: cards.filter(card => card.offsetTop === top).length }
          })
          assert.deepEqual([wide, faults, holes], [0, [], 0], `${tab} ${where}`)
          if (tab === 'Explore') assert.equal(across, wanted[at], `columns ${where}`)
        }
      }
      await context.close()
    }))
  },

  /** The only game of a host shows its maps as cards, however many it has. Only a narrow page has rows. */
  async onlyGame({ base }) {
    const most = { '3840x1552': 4, '2560x1392': 3, '1920x1032': 5, '1366x720': 4, '1200x1552': 3, '390x844': 0 }
    await Promise.all(Object.entries(most).map(async ([size, columns]) => {
      const [width, height] = size.split('x').map(Number) as [number, number]
      const context = await newContext({ viewport: { width, height } }), page = await context.newPage()
      let total = 1
      await context.addInitScript('globalThis.__name = value => value')
      await context.route('**/catalog.json', async route => {
        const catalog = await (await route.fetch()).json(), game = catalog.games[0]
        const maps = Array.from({ length: total }, (_, n) => ({ ...game.maps[n % game.maps.length], id: `map-${n}`, name: n % 3 ? `Map ${n}` : `The long way around ${n}` }))
        await route.fulfill({ json: { ...catalog, games: [{ ...game, maps }] } })
      })
      let start: number[] | undefined
      for (const count of [1, 2, 3, 12]) {
        total = count
        const where = `with ${count} maps at ${size}`
        await page.goto(base)
        await page.waitForFunction(count => document.querySelectorAll('.library .game-page .map').length === count, count)
        const found = await page.evaluate(() => {
          const faults: string[] = [], box = (node: Element) => node.getBoundingClientRect(), scroll = document.querySelector('.scroll')!
          const maps = [...document.querySelectorAll('.game-page .map')], about = box(document.querySelector('.game-page .about')!), primary = box(document.querySelector('.game-page .primary')!)
          for (const map of maps) {
            const name = map.querySelector('h4')!.textContent, frame = box(map), parts = [map.querySelector('img')!, ...map.querySelector(':scope > div')!.children, ...map.querySelector('footer')!.children].filter(part => part.tagName !== 'FOOTER' && box(part).width > 1)
            for (const part of map.querySelectorAll(':scope > *, h4, p, footer, .size span:not(.sr), button')) {
              const { left, right, top, bottom } = box(part)
              if (left < frame.left - 1 || right > frame.right + 1 || top < frame.top - 1 || bottom > frame.bottom + 1 || part.scrollWidth > part.clientWidth + 1 && part.clientWidth) faults.push(`${name}: ${part.className || part.tagName} is cut off`)
            }
            if (parts.some((one, i) => parts.some((other, j) => i < j && box(one).right > box(other).left + 1 && box(other).right > box(one).left + 1 && box(one).bottom > box(other).top + 1 && box(other).bottom > box(one).top + 1))) faults.push(`${name}: its parts overlap`)
          }
          const first = box(maps[0]!), across = maps.filter(map => Math.abs(box(map).top - first.top) < 1)
          return { faults, across: across.length, level: new Set(across.map(map => Math.round(box(map).height))).size, wide: scroll.scrollWidth - scroll.clientWidth,
            cards: box(maps[0]!.querySelector('img')!).width > first.width * 0.9, below: first.top >= about.bottom, start: [primary.left, primary.top].map(Math.round) }
        })
        assert.deepEqual([found.faults, found.wide, found.level], [[], 0, 1], where)
        assert.deepEqual([found.cards, found.below, found.across], [columns > 0, true, Math.min(count, columns || 1)], `cards below the facts ${where}`)
        start ??= found.start
        // A list longer than the window only makes room for its scrollbar.
        assert.ok(found.start.every((side, i) => Math.abs(side - start![i]!) <= 20), `the first button keeps its place ${where}, ${found.start} after ${start}`)
        await page.locator('.game-page .map').last().getByRole('button').last().click({ trial: true })
      }
      await context.close()
    }))
  },

  /** What the player folds away stays away on this device, and the keyboard always has a place after a game closes. */
  async shelves({ base }) {
    const context = await newContext({ viewport: { width: 1280, height: 800 } }), page = await context.newPage()
    await withInvented(context)
    await page.goto(base)
    await heading(page, 'Games').waitFor()
    const fold = page.getByRole('button', { name: 'New', exact: true }), cards = page.getByRole('region', { name: 'New', exact: true }).locator('.game')
    assert.equal(await fold.getAttribute('aria-expanded'), 'true')
    assert.ok(await cards.count() > 2)
    await fold.press('Enter')
    await cards.first().waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'New')
    await page.reload()
    await fold.waitFor()
    assert.equal(await fold.getAttribute('aria-expanded'), 'false')
    assert.equal(await cards.count(), 0)
    await fold.click()
    await cards.first().waitFor()

    // All of a section is the whole list in the same order.
    const newest = await cards.first().locator('h3').textContent()
    await button(page, 'See all: New').click()
    assert.equal(await page.locator('.game h3').first().textContent(), newest)

    // The card that opened a game gets the keyboard back, however the game closes. The page below hears nothing meanwhile.
    const opened = page.getByRole('dialog'), focus = () => page.evaluate(() => document.activeElement?.textContent)
    for (const close of ['Escape', 'Close']) {
      const title = page.locator('.game h3 button').nth(4), name = await title.textContent()
      await title.press('Enter')
      await opened.waitFor()
      assert.equal(await page.locator('.game.open h3').textContent(), name)
      assert.ok(await page.locator('.library').evaluate(node => !!node.closest('[inert]')), 'the library is out of reach')
      if (close === 'Escape') await page.keyboard.press('Escape')
      else await button(opened, 'Close').press('Enter')
      await opened.waitFor({ state: 'detached' })
      await page.waitForFunction(name => document.activeElement?.textContent === name, name)
    }
    // Card, star, play, and then the next card.
    const names = async () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
    const title = (await focus())!, seen: (string | null | undefined)[] = []
    for (let stop = 0; stop < 3; stop++) { await page.keyboard.press(tabKey); seen.push(await names()) }
    assert.deepEqual(seen, [`Favorite ${title}`, `Create a party with ${title}`, await page.locator('.game h3').nth(5).textContent()])

    // A favorite that stops being one while its details are open leaves the list.
    for (const name of ['Cairn', 'Kiln']) await page.getByRole('button', { name: `Favorite ${name}`, exact: true }).click()
    await page.getByRole('navigation', { name: 'Games' }).getByRole('button', { name: /^Favorites/ }).click()
    for (const [name, next] of [['Cairn', 'Kiln'], ['Kiln', 'Explore games']] as const) {
      await page.locator('.game', { hasText: name }).locator('h3 button').click()
      await opened.getByRole('button', { name: `Favorite ${name}`, exact: true }).click()
      await page.keyboard.press('Escape')
      await page.waitForFunction(next => document.activeElement?.textContent === next, next)
    }

    // The filters fold away in a smaller window. Whoever was on one goes on at the button that brings them back.
    await button(page, 'Explore games').click()
    await page.getByRole('checkbox', { name: /^Puzzle/ }).check()
    await page.setViewportSize({ width: 700, height: 800 })
    await page.waitForFunction(() => document.activeElement?.textContent === 'Filters (1)')
  },

  async refusals({ open, create }) {
    const page = await open()
    // The host updates between the page and its list of games.
    await page.route('**/catalog.json', async route => {
      const catalog = await (await route.fetch()).json()
      await route.fulfill({ json: { ...catalog, revision: 'x'.repeat(64) } })
    })
    await page.reload()
    await page.getByText('The host runs another version.').waitFor()
    await page.unroute('**/catalog.json')
    await button(page, 'Try again').click()
    await heading(page, 'Games').waitFor()
    // A party needs a name, wherever it begins.
    const nameless = async (field: string) => {
      await page.getByText('Choose a name first.').waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.id), field)
    }
    await createParty(page, 'Signal')
    await button(page.locator('.question'), 'Create party').click()
    await nameless('question-name')
    await button(page, 'Cancel').click()
    await toPage(page, 'party')
    await button(page, 'Create party').click()
    await nameless('player-name')
    await page.keyboard.type('Noor')
    await pasteInvitation(page, 'nonsense')
    await button(page, 'Join').click()
    await page.getByRole('alert').filter({ hasText: 'not an invitation' }).waitFor()
    await pasteInvitation(page, 'aaaa bbbb')
    await button(page, 'Join').click()
    await page.getByRole('alert').filter({ hasText: /room|party|invitation/i }).waitFor()

    await button(page, 'Settings').click()
    const own = page.getByLabel('Your name')
    await own.fill('No\u202Eor')
    await own.press('Enter')
    await page.getByRole('alert').filter({ hasText: 'visible characters' }).waitFor()
    assert.equal(await own.inputValue(), 'Noor')

    // A name has room for 24 characters, whatever they look like. The next one does not fit.
    const dice = '🎲'.repeat(24)
    for (const [typed, kept] of [[dice + '🎲', dice], ['a'.repeat(30), 'a'.repeat(24)], [dice, dice]] as const) {
      await own.fill(typed)
      assert.equal(await own.inputValue(), kept)
    }
    await own.evaluate((field: HTMLElement) => {
      for (const last of [{ isComposing: true }, { keyCode: 229 }]) field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...last }))
    })
    assert.ok(await own.evaluate((field: HTMLElement) => field === document.activeElement), 'an input method keeps its Enter')
    await own.press('Enter')
    await page.reload()
    await toPage(page, 'party')
    const first = page.getByLabel('Your name')
    assert.equal(await first.inputValue(), dice)
    // Safari on a Mac selects the name with the focus, and End does not move the cursor there.
    await first.evaluate((field: HTMLInputElement) => { field.focus(); field.setSelectionRange(field.value.length, field.value.length) })
    await page.keyboard.insertText('🎲')
    assert.equal(await first.inputValue(), dice)
    // In the middle of a full name the new part gives way, and the cursor stays there.
    const letters = 'abcdefghijklmnopqrstuvwx'
    const middle = () => first.evaluate((field: HTMLInputElement) => field.setSelectionRange(3, 3))
    const cursor = () => first.evaluate((field: HTMLInputElement) => field.selectionStart)
    await first.fill(letters)
    await middle()
    await page.keyboard.insertText('🎲')
    assert.deepEqual([await first.inputValue(), await cursor()], [letters, 3])
    // An input method writes and rewrites text of its own. Nothing touches it before it is done.
    await compose(first, 'abcにほdefghijklmnopqrstuvwx', 5, false)
    await page.waitForTimeout(50)
    assert.equal(await first.inputValue(), 'abcにほdefghijklmnopqrstuvwx')
    await compose(first, 'abc日本defghijklmnopqrstuvwx', 5, true)
    assert.deepEqual([await first.inputValue(), await cursor()], [letters, 3])
    // Text that is dropped arrives selected.
    await first.evaluate((field: HTMLInputElement) => {
      field.value = 'abcXdefghijklmnopqrstuvwx'
      field.setSelectionRange(3, 4)
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromDrop' }))
    })
    assert.equal(await first.inputValue(), letters)
    if (engine === 'chromium') {
      const keyboard = await page.context().newCDPSession(page)
      await first.fill(letters.slice(0, 23))
      await middle()
      for (const text of ['に', 'にほ', 'にほん']) {
        await keyboard.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
        assert.equal(await first.inputValue(), 'abc' + text + letters.slice(3, 23))
      }
      await keyboard.send('Input.insertText', { text: '日本' })
      assert.deepEqual([await first.inputValue(), await cursor()], ['abc日' + letters.slice(3, 23), 4])
    }
    await first.fill('Ada')
    await page.keyboard.insertText('🎲')
    assert.equal(await first.inputValue(), 'Ada🎲')
    await first.fill(dice)
    await button(page, 'Create party').click()
    await heading(page, 'Your party').waitFor()
    assert.equal(await page.locator('.members .name').first().innerText(), dice)

    const host = await create('Sol')
    const guest = await invite(host, 'Jules')
    await button(host, 'Remove Jules').click()
    await button(host, 'Remove Jules?').click()
    await guest.getByRole('alert').waitFor()
    await host.locator('.members .name', { hasText: 'Jules' }).waitFor({ state: 'detached' })
    const heir = await invite(host, 'Robin')
    await button(host, 'Leave').click()
    await button(host, 'Leave the party?').click()
    await heading(host, 'Games').waitFor()
    assert.equal(new URL(host.url()).hash, '')
    await heading(heir, 'Your party').waitFor()
  },

  /** A map can say what its team totals count. Players keep their own score, and another map changes nothing about a finished round. */
  async totals({ create }) {
    const host = await create('Bram', 'Orbit')
    await invite(host, 'Cato')
    await chooseMap(host, 'Double', 1)
    await button(host, 'Launch').click()
    await playing(host)
    for (let i = 0; i < 2; i++) await game(host).locator('#tap').click()
    await host.locator('.scores').waitFor()
    const cells = () => host.locator('.scores tr', { hasText: /Player|Sun|Bram/ }).evaluateAll(rows => rows.map(row => [...row.children].map(cell => cell.textContent)))
    const expected = [['Player', 'Taps', 'Bonus', 'Score'], ['Sun', 'Points 4'], ['Bram', '2', '2', '4']]
    assert.deepEqual(await cells(), expected)
    await chooseMap(host, 'Relay', 1)
    await heading(host, 'Relay').first().waitFor()
    assert.deepEqual(await cells(), expected)
    // Without a label the total stands under Score, and every column keeps its cell.
    await chooseMap(host, 'Double')
    await button(host, 'Launch').click()
    await playing(host)
    for (let i = 0; i < 2; i++) await game(host).locator('#tap').click()
    await host.locator('.scores').waitFor()
    assert.deepEqual((await cells())[1], ['Sun', '', '', '4'])

    // One player finished without a time, and one has a real zero. Each number stays in its own column.
    const context = await newContext()
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failed = true; console.error('FAIL  totals', error.message) })
    await page.routeWebSocket('**/ws*', socket => {
      const server = socket.connectToServer()
      server.onMessage(message => {
        const event = typeof message === 'string' ? JSON.parse(message) : null
        const result = event?.room?.result
        if (result) result.stats = Object.fromEntries(result.match.players.map(({ id, name }: { id: string; name: string }) => [id, name === 'Dirk' ? { bonus: 0 } : { taps: 3 }]))
        socket.send(event ? JSON.stringify(event) : message)
      })
    })
    await page.goto(await host.getByLabel('Invite link').inputValue())
    await enterName(page, 'Dirk')
    await button(page, 'Join party').click()
    await heading(page, "Bram's party").waitFor()
    await host.locator('.board').getByRole('radio', { name: 'Players' }).check()
    await host.locator('.members .name', { hasText: 'Dirk' }).waitFor()
    await button(host, 'Rematch').click()
    await Promise.all([playing(host), playing(page)])
    for (let i = 0; i < 2; i++) await game(host).locator('#tap').click()
    await page.locator('.scores').waitFor()
    const own = (name: string) => page.getByRole('row', { name }).getByRole('cell').evaluateAll(cells => cells.map(cell => cell.textContent))
    assert.deepEqual((await own('Dirk')).slice(0, 2), ['–Not reported', '0'])
    assert.deepEqual((await own('Bram')).slice(0, 2), ['3', '–Not reported'])
    await button(page, 'History').click()
    assert.equal(await page.locator('.rounds li p').innerText(), 'Bonus 0')
  },

  /** After a graphics problem no game starts on that device until its player agrees. Nobody else hears why. */
  async graphics({ base, open }) {
    const host = await open()
    let fate: 'arrives' | 'refused' | 'lost' | 'unanswered' = 'arrives'
    /** Notes every game frame and every question, however short it was there, and where the last press landed. */
    const watch = () => {
      const seen = { frames: 0, questions: 0 }
      Object.assign(window, { seen, pressed: 'nothing' })
      addEventListener('pointerdown', ({ target }) => { if (target instanceof Element) Object.assign(window, { pressed: target.id || target.className || target.tagName }) }, true)
      if (self === top) new MutationObserver(changes => {
        for (const node of changes.flatMap(change => [...change.addedNodes])) {
          if (!(node instanceof Element)) continue
          for (const part of [node, ...node.querySelectorAll('*')]) {
            if (part.matches('iframe')) seen.frames++
            if (part.matches('button') && part.textContent === 'Start game') seen.questions++
          }
        }
      }).observe(document, { childList: true, subtree: true })
    }
    const seen = (page: Page) => page.evaluate(() => Object.values((window as unknown as { seen: object }).seen) as number[])
    await host.routeWebSocket('**/ws*', socket => {
      const server = socket.connectToServer()
      socket.onMessage(message => {
        const now = typeof message === 'string' && JSON.parse(message).type === 'launch' ? fate : 'arrives'
        if (now !== 'arrives') fate = 'arrives'
        if (now === 'arrives' || now === 'unanswered') server.send(message)
        if (now === 'lost' || now === 'unanswered') void socket.close()
        if (now === 'refused') socket.send(JSON.stringify({ type: 'error', code: 'other', message: 'Not every player is back yet.' }))
      })
    })
    await host.addInitScript('globalThis.__name = value => value')
    await host.addInitScript(watch)
    /** The running game reports the problem. If the page does not answer, the error tells what it did instead. */
    const breakDown = async (page: Page) => {
      await game(page).locator('#graphics').click()
      try {
        await page.getByRole('alert').filter({ hasText: 'Signal reports a graphics problem on this device. Wait for the result or leave.' }).waitFor()
      } catch (cause) {
        const pressed = await Promise.all(page.frames().map(frame => frame.evaluate(() => (window as unknown as { pressed: string }).pressed)))
        const shown = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
        throw new Error(`No word about the problem. Pressed in the page and its games: ${pressed}. The page says: ${shown}`, { cause })
      }
    }
    // This browser keeps nothing for a tab. The pause still holds for as long as the page lives.
    await host.addInitScript(() => {
      if (self === top) Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Denied', 'SecurityError') } })
    })
    await host.goto(base)
    assert.equal(await host.evaluate(() => { try { return typeof sessionStorage } catch { return 'denied' } }), 'denied')
    await enterName(host, 'Pim')
    await createParty(host, 'Signal')
    await heading(host, 'Your party').waitFor()
    const context = await newContext()
    let fails = false
    await context.exposeFunction('failsNow', () => fails)
    await context.addInitScript(() => {
      type Session = { failed(report: 'graphics'): void }
      const page = globalThis as unknown as { failsNow(): Promise<boolean>; beforeSettings?: (session: Session) => Promise<void> }
      page.beforeSettings = async session => {
        if (!await page.failsNow()) return
        session.failed('graphics')
        await new Promise(() => {})
      }
    })
    await context.addInitScript('globalThis.__name = value => value')
    await context.addInitScript(watch)
    const guest = await context.newPage(), sent: string[] = []
    guest.setDefaultTimeout(8000)
    guest.on('pageerror', error => { failed = true; console.error('FAIL  graphics', error.message) })
    let slow = false, news = 0
    await guest.routeWebSocket('**/ws*', socket => {
      const server = socket.connectToServer()
      let release: (() => void) | undefined
      socket.onMessage(message => {
        if (typeof message !== 'string') return server.send(message)
        sent.push(message)
        const { type, matchId } = JSON.parse(message)
        if (!slow || type !== 'failed') return server.send(message)
        // The party goes on loading for a moment and says so before it hears of the failure.
        release = () => server.send(message)
        server.send(JSON.stringify({ type: 'preparing', matchId, percent: 50 }))
      })
      server.onMessage(message => {
        socket.send(message)
        if (!release || typeof message !== 'string') return
        news++
        setTimeout(release, 300)
        release = undefined
      })
    })
    const enter = async () => {
      await enterName(guest, 'Zoë')
      await button(guest, 'Join party').click()
      await heading(guest, "Pim's party").waitFor()
    }
    const end = async () => {
      await button(host, 'End match').click()
      await button(host, 'End for everyone?').click()
      await Promise.all([heading(host, 'Your party').waitFor(), heading(guest, "Pim's party").waitFor()])
    }
    const paused = guest.getByText('Games are paused in this tab because Signal reported a graphics problem.')
    await guest.goto(await host.getByLabel('Invite link').inputValue())
    await enter()
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])

    // One player stops, the other plays on.
    await breakDown(guest)
    assert.deepEqual([await guest.locator('iframe').count(), await host.locator('iframe').count()], [0, 1])
    await end()
    await paused.waitFor()

    // The next round waits for this player and starts nothing here.
    await button(host, 'Launch').click()
    await button(guest, 'Start game').waitFor()
    await guest.getByText('Your party is waiting for you.').waitFor()
    await guest.waitForTimeout(700)
    assert.deepEqual(await seen(guest), [1, 1], 'only the frame of the first round, and one question')
    assert.equal(await host.locator('.loading li', { hasText: 'Zoë' }).innerText().then(text => text.replace(/\s+/g, ' ')), 'Zoë Loading')
    await button(guest, 'Start game').click()
    await Promise.all([playing(host), playing(guest)])
    await end()
    assert.equal(await paused.count(), 0)

    // The same before a round begins. Agreeing ahead leaves no question for later.
    fails = slow = true
    await button(host, 'Launch').click()
    await host.getByText('Zoë could not load the game.').waitFor()
    await paused.waitFor()
    assert.deepEqual(await seen(guest), [3, 1], 'the failed start asks nothing by itself')
    fails = slow = false
    assert.ok(news, 'the party had news in between')
    // The question is still there after a reload.
    await guest.reload()
    await enter()
    await paused.waitFor()
    // It belongs to this tab. The same link pasted into another one starts without it.
    const other = await context.newPage()
    await other.goto(guest.url())
    await enterName(other, 'Ada')
    await button(other, 'Join party').click()
    await heading(other, "Pim's party").waitFor()
    assert.equal(await other.getByText('Games are paused').count(), 0)
    // A tab that the paused one opens inherits the question. Answering it there leaves this one alone.
    const [copy] = await Promise.all([context.waitForEvent('page'), guest.evaluate(() => { window.open(location.href) })])
    await enterName(copy, 'Kim')
    await button(copy, 'Join party').click()
    await button(copy, 'Allow games').click()
    await copy.getByText('Games are paused').waitFor({ state: 'detached' })
    assert.equal(await paused.count(), 1)
    await Promise.all([other.close(), copy.close()])
    for (const name of ['Ada', 'Kim']) await host.locator('.members .name', { hasText: name }).waitFor({ state: 'detached', timeout: 20_000 })
    await button(guest, 'Allow games').click()
    await paused.waitFor({ state: 'detached' })
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])

    // A host who launches again has chosen.
    await breakDown(host)
    await end()
    await host.getByText('Launching starts them again.').waitFor()
    assert.equal(await button(host, 'Allow games').count(), 0)
    // A launch that the party refuses or never hears starts nothing, so the pause stays.
    fate = 'refused'
    await button(host, 'Launch').click()
    await host.getByText('Not every player is back yet.').waitFor()
    await host.getByText('Launching starts them again.').waitFor()
    fate = 'lost'
    await button(host, 'Launch').click()
    await host.getByText('Connection lost', { exact: false }).first().waitFor()
    await host.locator('.status .online').waitFor()
    await host.getByText('Launching starts them again.').waitFor()
    // The party heard this one, only its answer got lost. That is no reason to ask again.
    fate = 'unanswered'
    assert.equal(await guest.getByText(/graphics|paused/i).count(), 0, 'nobody else hears about it')
    await button(host, 'Launch').click()
    await Promise.all([playing(host), playing(guest)])
    // The failure itself went out as it always did, without a reason.
    const reports = sent.map(text => JSON.parse(text) as Record<string, unknown>).filter(({ type }) => type === 'failed')
    assert.deepEqual(reports.map(report => Object.keys(report).sort()), [['matchId', 'type']])
    assert.deepEqual(sent.filter(text => /graphics|paused/i.test(text)), [])
    assert.equal((await seen(host))[1], 0, 'a host who launches is never asked again')
  },

  async readyReconnect({ create }) {
    const host = await create('Wim')
    const guest = await visit('Zoë', await host.getByLabel('Invite link').inputValue())
    let line: WebSocketRoute | undefined
    let offline = false
    await guest.routeWebSocket('**/ws*', socket => {
      if (offline) return void socket.close()
      line = socket
      socket.connectToServer()
    })
    await button(guest, 'Join party').click()
    await host.locator('.board .name', { hasText: 'Zoë' }).waitFor()
    // Let the guest finish first. The host can still see the list while its own frame waits.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await host.route('**/play/**', async route => { await held; await route.continue() })
    try {
      await button(host, 'Launch').click()
      const row = host.locator('.loading li', { hasText: 'Zoë' })
      await row.getByText('Ready', { exact: true }).waitFor()
      await row.locator('svg').waitFor()
      offline = true
      await line!.close()
      await row.getByText('Reconnecting').waitFor()
      assert.equal(await row.locator('svg').count(), 0)
      offline = false
      await row.getByText('Ready', { exact: true }).waitFor()
      await row.locator('svg').waitFor()
    } finally { release() }
    await Promise.all([playing(host), playing(guest)])
  },

  async interruption({ create }) {
    const host = await create('Wim')
    const context = await newContext()
    const guest = await context.newPage()
    let line: WebSocketRoute | undefined
    let blocked = false
    await guest.routeWebSocket('**/ws*', socket => {
      if (blocked) return void socket.close()
      line = socket
      socket.connectToServer()
    })
    await guest.goto(await host.getByLabel('Invite link').inputValue())
    await enterName(guest, 'Zoë')
    await button(guest, 'Join party').click()
    await heading(guest, "Wim's party").waitFor()
    blocked = true
    await line!.close()
    await guest.getByText('Connection lost. Trying again', { exact: true }).waitFor()
    await guest.getByText('Your place is kept for a moment.').waitFor()
    const picks = (await openGame(guest, 'Signal')).getByRole('button', { name: /^(Play .*next|Add .*to (the )?queue)$/ })
    assert.ok(await picks.count() > 2)
    for (const pick of await picks.all()) assert.ok(await pick.isDisabled(), 'nothing can be chosen offline')
    await toPage(guest, 'party')
    await host.locator('.members li', { hasText: 'Zoë' }).getByText('Reconnecting').waitFor()
    assert.equal(await button(host, 'Launch').isDisabled(), true)
    blocked = false
    await guest.locator('.status .online').waitFor()
    await host.locator('.members li', { hasText: 'Zoë' }).getByText('Reconnecting').waitFor({ state: 'detached' })

    // Nobody hears a host without a connection, so nothing pretends to end the round.
    await button(host, 'Leave').click()
    await button(host, 'Leave the party?').click()
    await button(guest, 'Launch').click()
    await playing(guest)
    await button(guest, 'End match').click()
    await button(guest, 'End for everyone?').waitFor()
    blocked = true
    await line!.close()
    await guest.getByText('Connection lost. Trying again', { exact: true }).waitFor()
    assert.equal(await button(guest, 'End match').isDisabled(), true)
    assert.equal(await button(guest, 'Leave').isEnabled(), true)
    blocked = false
    await guest.locator('.matchbar .tally').waitFor()
    await button(guest, 'End match').click()
    await button(guest, 'End for everyone?').click()
    await heading(guest, 'Your party').waitFor()
  },

  async guide() {
    const host = await serve(4, 'guides')
    const page = await host.open('Noor')
    const panel = guideOf(page)
    const focused = () => page.evaluate(() => document.activeElement?.textContent)
    const open = async (within: Page | Locator = page) => { await button(within, 'Guide').click(); await panel.waitFor() }
    const { press, reach, back } = keyboard(page)
    /** Every stop of the keyboard, both ways round. Nothing under the guide may be among them. */
    async function stops() {
      const seen = new Set<string>()
      for (const key of [tabKey, tabKey.replace('Tab', 'Shift+Tab')]) for (let i = 0; i < 45; i++) {
        await press(key)
        const [name, covered] = await page.evaluate(() => {
          const at = document.activeElement!, { left, top, width, height } = at.getBoundingClientRect()
          // The turn of the browser itself.
          if (at === document.body) return ['', false] as const
          const over = document.elementFromPoint(left + width / 2, top + height / 2)
          return [at.tagName === 'IFRAME' ? 'the game' : (at.getAttribute('aria-label') || at.textContent)!.trim(), !at.closest('.guide-panel, .documents') && !!over?.closest('.guide-panel, .documents')] as const
        })
        assert.equal(covered, false, `${name} has the keyboard under the guide`)
        seen.add(name)
      }
      return seen
    }

    // The library shows all of it, and nothing for a game without one.
    const signal = await openGame(page, 'Signal')
    await open(signal)
    assert.deepEqual(await panel.getByRole('navigation').getByRole('button').allTextContents(), ['The idea', 'Moves', 'Double'])
    assert.deepEqual(await panel.locator('kbd').allTextContents(), ['Space', 'L'])
    assert.ok(await panel.locator('.entries img').evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth > 0)))
    await panel.getByRole('navigation').getByRole('button', { name: 'Double' }).click()
    assert.equal(await focused(), 'Double')
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    assert.equal(await focused(), 'Signal', 'the focus returns to the game that the player opened first')
    assert.equal(await button(await openGame(page, 'Orbit'), 'Guide').count(), 0)

    // In a narrow window it covers the page, which the keyboard then cannot reach.
    await createParty(page, 'Signal')
    await heading(page, 'Your party').waitFor()
    await page.setViewportSize({ width: 720, height: 540 })
    await open()
    assert.equal(await inView(button(page, 'Launch')), false)
    await button(panel, 'Close').click()
    await button(page, 'Launch').waitFor()
    assert.equal(await focused(), 'Guide')
    await press('Enter')
    await panel.waitFor()
    const only = await stops()
    assert.ok(only.has('Close') && !only.has('Launch') && !only.has('Settings'), 'the keyboard stays in the guide')
    // The last stop can have been the browser itself, and Escape is for what has the focus.
    await reach('Close')
    await press('Escape')
    await panel.waitFor({ state: 'detached' })

    // With room for both the page moves over for a panel. All of it stays in view and works.
    await page.setViewportSize({ width: 1280, height: 800 })
    await back('Guide')
    await press('Enter')
    await panel.waitFor()
    await button(panel, 'Panel').click()
    const both = await stops()
    for (const name of ['Close', 'Launch', 'Leave', 'Settings']) assert.ok(both.has(name), name + ' is within reach')
    assert.ok(await inView(button(page, 'Launch')))

    // The guide of this map is not the one the library offers. The first press brings that.
    await back('Games')
    await press('Enter')
    // Below 32rem the panel has a list instead of the row of tabs.
    await page.setViewportSize({ width: 1920, height: 1032 })
    await openGame(page, 'Signal')
    assert.equal(await button(page, 'Guide').getAttribute('aria-expanded'), 'false')
    await reach('Guide')
    await press('Enter')
    await panel.getByRole('navigation').getByRole('button', { name: 'Double' }).waitFor()
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Signal', 'Signal guide', 'Orbit'], 'a game has one guide')
    await press('Escape')
    await panel.waitFor({ state: 'detached' })
    await toPage(page, 'party')

    // A browser that blocks the window leaves the panel where it is.
    await open()
    await page.evaluate(() => { const { open } = window; window.open = () => { window.open = open; return null } })
    await button(panel, 'Own window').click()
    await panel.getByRole('alert').filter({ hasText: 'Your browser blocked the window' }).waitFor()

    const [own] = await Promise.all([page.waitForEvent('popup'), button(panel, 'Own window').click()])
    own.on('pageerror', error => { failed = true; console.error('FAIL  guide', error.message) })
    own.on('console', message => { if (message.type() === 'error') { failed = true; console.error('FAIL  guide', message.text()) } })
    await panel.waitFor({ state: 'detached' })
    await heading(own, 'Signal guide').waitFor()
    assert.equal(await own.title(), 'Signal guide · GameLobby')
    // The games stay open in their tabs.
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Signal', 'Orbit'])
    await button(page, 'Close').click()
    await page.setViewportSize({ width: 1280, height: 800 })
    assert.ok(await own.locator('img').evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth > 0)))
    const look = (page: Page) => page.evaluate(() => getComputedStyle(document.body).color + getComputedStyle(document.querySelector('h1')!).fontFamily)
    await own.waitForFunction(() => document.styleSheets.length > 0)
    assert.equal(await look(own), await look(page), 'both look alike')
    assert.equal(await own.locator('kbd').first().evaluate(node => getComputedStyle(node).borderWidth), '1px 1px 2px')
    assert.equal(await heading(own, 'Double').count(), 0, 'only the chosen map counts')

    // It follows the map, the keys and the theme of the lobby.
    await chooseMap(page, 'Double')
    await heading(own, 'Double').waitFor()
    const key = own.locator('kbd').first()
    await page.getByRole('radio', { name: 'You' }).check()
    await page.getByRole('button', { name: /^Jump \(Tap\):/ }).click()
    await page.keyboard.press('KeyJ')
    await key.filter({ hasText: 'J' }).waitFor()
    await button(page, 'Settings').click()
    await page.getByRole('radio', { name: 'Dark' }).check()
    await own.locator('html[data-theme=dark]').waitFor()
    assert.equal(await look(own), await look(page))
    await toPage(page, 'party')

    // Asking again fills the same window. Loading it again does not empty it.
    await button(page, 'Guide').click()
    assert.equal(await panel.count(), 0)
    assert.equal(page.context().pages().length, 2)
    await own.reload().catch(() => {})
    await heading(own, 'Double').waitFor()
    await own.waitForFunction(() => document.styleSheets.length > 0)
    assert.deepEqual([await key.textContent(), await look(own)], ['J', await look(page)])
    // It goes along to the library and back to the party.
    await button(await openGame(page, 'Signal'), 'Guide').click()
    await own.getByText('This map in Two by two', { exact: true }).waitFor()
    await button(page, 'Close').click()
    await toPage(page, 'party')
    await own.getByText('On this map in Two by two', { exact: true }).waitFor()

    // It stays during a round, where the same key changes too.
    await button(page, 'Launch').click()
    await playing(page)
    await button(page, 'Preferences').click()
    await page.getByRole('button', { name: /^Jump \(Tap\):/ }).click()
    await page.keyboard.press('KeyK')
    await key.filter({ hasText: 'K' }).waitFor()
    await button(page, 'Close').click()
    await own.close()

    // Without the window the button opens the panel beside the round, in the place of Preferences. The keys go back to the game.
    await button(page, 'Preferences').click()
    await open()
    await page.getByRole('complementary', { name: 'Preferences' }).waitFor({ state: 'detached' })
    await heading(page, 'Double').last().waitFor()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    const playingAgain = () => page.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
    await playingAgain()

    // A game under the guide hears nothing. Whichever way the guide closes, the next key is for the game.
    await game(page).locator('body').evaluate(body => addEventListener('keydown', event => { body.dataset.keys = (body.dataset.keys ?? '') + event.code + ' ' }))
    const heard = () => game(page).locator('body').evaluate(body => { const { keys = '' } = body.dataset; delete body.dataset.keys; return keys.replaceAll(/(Shift|Alt|Tab)[a-zA-Z]* /g, '').trim() })
    await press('KeyD')
    assert.equal(await heard(), 'KeyD')
    await page.setViewportSize({ width: 720, height: 540 })
    await button(page, 'Guide').focus()
    await press('Enter')
    await panel.waitFor()
    assert.equal((await stops()).has('the game'), false)
    await press('KeyD')
    assert.equal(await heard(), '')
    await back('Guide')
    await press('Enter')
    await panel.waitFor({ state: 'detached' })
    await playingAgain()
    await press('KeyA')
    assert.equal(await heard(), 'KeyA')
    // Beside the guide the game has the rest of the window, and keys once the player turns to it. It loses them when it gets covered.
    await page.setViewportSize({ width: 1280, height: 800 })
    await open()
    const [frame, aside] = [await page.locator('iframe').boundingBox(), await panel.boundingBox()]
    assert.equal(frame!.x + frame!.width, aside!.x)
    assert.ok((await stops()).has('the game'))
    await page.locator('iframe').focus()
    await page.setViewportSize({ width: 720, height: 540 })
    await page.waitForFunction(() => document.activeElement?.tagName !== 'IFRAME')
    await press('KeyS')
    assert.equal(await heard(), '')
    await page.setViewportSize({ width: 1280, height: 800 })
    await button(page, 'Guide').click()
    await panel.waitFor({ state: 'detached' })
    await playingAgain()
    await press('KeyW')
    assert.equal(await heard(), 'KeyW')

    // A panel that is open at launch goes when play starts.
    await button(page, 'End match').click()
    await button(page, 'End for everyone?').click()
    await open()
    await reach('Launch', tabKey.replace('Tab', 'Shift+Tab'))
    await press('Enter')
    await playing(page)
    await panel.waitFor({ state: 'detached' })

    // The window closes with the lobby. Leaving the party does not close it.
    await open()
    const [last] = await Promise.all([page.waitForEvent('popup'), button(panel, 'Own window').click()])
    await heading(last, 'Double').waitFor()
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    await heading(page, 'Games').waitFor()
    assert.equal(last.isClosed(), false)
    await Promise.all([last.waitForEvent('close'), page.reload()])

    // A screen to touch has no second window.
    const phone = await (await newContext({ viewport: { width: 390, height: 844 }, ...engine !== 'firefox' && { isMobile: true }, hasTouch: true })).newPage()
    await phone.goto(host.base)
    await button(await openGame(phone, 'Signal'), 'Guide').click()
    await guideOf(phone).waitFor()
    if (engine === 'chromium') assert.equal(await button(phone, 'Own window').count(), 0)

    // In another mode the guide tells what that one is about, beside what holds for the whole game.
    const wide = { width: 1280, height: 800 }, narrow = { width: 720, height: 540 }
    const ada = await host.create('Ada'), hers = guideOf(ada), keys = keyboard(ada)
    const says = (text: string) => hers.getByText(text, { exact: true })
    await chooseMap(ada, 'Double')
    await button(ada, 'Guide').click()
    await button(hers, 'Panel').click()
    for (const text of ['On this map in Two by two', 'Two points for each tap.', 'Tap first.']) await says(text).waitFor()
    await button(ada, 'Change mode').click()
    await ada.locator('#party-mode').selectOption({ label: 'Calm' })
    for (const text of ['On this map in Calm', 'Nobody is in a hurry.', 'One tap a second.', 'Tap first.']) await says(text).waitFor()
    assert.equal(await says('Two points for each tap.').count(), 0)
    // The library describes the standard mode of every map, and names it.
    await toPage(ada, 'games')
    await button(await openGame(ada, 'Signal'), 'Guide').click()
    for (const text of ['This map in Two by two', 'Two points for each tap.']) await says(text).waitFor()
    assert.equal(await says('Nobody is in a hurry.').count(), 0)
    // Back in the party the guide is about its map and mode again, without another press.
    await toPage(ada, 'party')
    await says('On this map in Calm').waitFor()
    assert.equal(await says('Two points for each tap.').count(), 0)
    assert.equal(await button(ada, 'Guide').getAttribute('aria-expanded'), 'true')
    // Also when it was open on another game.
    await toPage(ada, 'games')
    await button(await openGame(ada, 'Echo'), 'Guide').click()
    await says('Tap when it sounds.').waitFor()
    await toPage(ada, 'party')
    await says('On this map in Calm').waitFor()
    assert.equal(await says('Tap when it sounds.').count(), 0)

    // A dialog that was open before the window got narrow stays in front of the guide, and works.
    await button(ada, /^Change (game or )?map$/).click()
    await ada.getByRole('dialog').waitFor()
    await ada.setViewportSize(narrow)
    for (const name of ['Cancel', 'Use this map']) await button(ada, name).click({ trial: true })
    await keys.press('ArrowUp', 'Enter')
    await mapsGone(ada, 'Enter in a narrow window')
    await says('On this map in Calm').waitFor({ state: 'detached' })
    await keys.reach('Close')
    await keys.press('Enter')
    await hers.waitFor({ state: 'detached' })
    await ada.setViewportSize(wide)

    // What a player has to do comes before what they read. In a narrow window the guide makes way, and the question has the keyboard.
    const zoe = await invite(ada, 'Zoë'), reading = guideOf(zoe), hands = keyboard(zoe)
    const stopped = 'Signal reports a graphics problem on this device.'
    async function asks(text: string) {
      await reading.waitFor({ state: 'detached' })
      await zoe.getByRole('alert').filter({ hasText: text }).waitFor()
      await zoe.waitForFunction(() => document.activeElement?.matches('.loading .notice'))
    }
    await button(ada, 'Launch').click()
    await Promise.all([playing(ada), playing(zoe)])
    await zoe.setViewportSize(narrow)
    await button(zoe, 'Guide').click()
    await reading.waitFor()
    // Nobody can press this under the guide. A game reports it by itself. Its frame goes at once, so this answers first.
    await game(zoe).locator('#graphics').evaluate((node: HTMLElement) => { setTimeout(() => node.click(), 50) })
    await asks(stopped)
    await button(ada, 'End match').click()
    await button(ada, 'End for everyone?').click()
    await Promise.all([heading(ada, 'Your party').waitFor(), heading(zoe, "Ada's party").waitFor()])

    // The next launch waits for this player. A key that was meant for the guide does not start the game.
    await button(zoe, 'Guide').click()
    await reading.waitFor()
    await button(ada, 'Launch').click()
    await asks('Your party is waiting for you.')
    await hands.press('Space', tabKey)
    assert.equal(await hands.place(), 'Start game')
    await hands.press('Enter')
    await Promise.all([playing(ada), playing(zoe)])

    // With room for both they stand beside each other until the window gets narrow.
    await zoe.setViewportSize(wide)
    await button(zoe, 'Guide').click()
    await reading.waitFor()
    await game(zoe).locator('#graphics').click()
    await zoe.getByRole('alert').filter({ hasText: stopped }).waitFor()
    assert.ok(await reading.isVisible())
    await zoe.setViewportSize(narrow)
    await asks(stopped)
  },

  /** A friend launches while this player reads. The first key after that is for the game. */
  async reader() {
    const { create } = await serve(4, 'guides')
    const ada = await create('Ada'), zoe = await invite(ada, 'Zoë')
    const panel = guideOf(zoe), { press, reach, place } = keyboard(zoe)
    let arrive = () => {}, gate = Promise.resolve()
    // The guide comes after everything else, so the way out of it is back.
    const backwards = tabKey.replace('Tab', 'Shift+Tab')
    await zoe.route('**/play/**', async route => { await gate; await route.continue() })
    /** Loading lasts until the player has done what they do meanwhile. */
    async function begin(meanwhile = async () => {}) {
      gate = new Promise(done => { arrive = done })
      await button(ada, 'Launch').click()
      await zoe.locator('.matchbar').waitFor()
      await meanwhile()
      arrive()
      await Promise.all([playing(ada), playing(zoe)])
      await panel.waitFor({ state: 'detached' })
    }
    async function end() {
      await button(ada, 'End match').click()
      await button(ada, 'End for everyone?').click()
      await Promise.all([heading(ada, 'Your party').waitFor(), heading(zoe, "Ada's party").waitFor()])
    }
    const read = async () => { await button(zoe, 'Guide').click(); await panel.waitFor() }
    const plays = async (key: string, after: string) => {
      // The app hands over the keyboard with a timer, right after the key or press that caused it.
      await zoe.waitForFunction(() => document.activeElement?.tagName === 'IFRAME', null, { timeout: 8000 })
        .catch(async cause => { throw new Error(`The game misses ${key} ${after}. ${await place() || 'Nothing'} has the keyboard`, { cause }) })
      await press(key)
      await game(zoe).locator(`body[data-key=${key}]`).waitFor()
    }
    for (const [at, width, height] of [['a narrow', 720, 540], ['a wide', 1280, 800]] as const) {
      const hears = async (after: string) => {
        await plays('KeyD', `in ${at} window, ${after}`)
        await end()
      }
      await zoe.setViewportSize({ width, height })
      await read()
      await begin()
      await hears('with a guide that was open in the party')
      await read()
      await begin(async () => {
        assert.equal(await zoe.evaluate(() => !!document.activeElement?.closest('.guide-panel')), true, `who reads the guide goes on in ${at} window`)
        await press('Escape')
        await panel.waitFor({ state: 'detached' })
      })
      await hears('after Escape closed the guide')
      await begin(async () => { await reach('Guide'); await press('Enter'); await panel.waitFor() })
      await hears('with a guide that was opened during loading')

      // A question or Preferences that the player opened meanwhile keeps the keyboard.
      await read()
      await begin(async () => { await reach('Leave', backwards); await press('Enter') })
      assert.equal(await place(), 'Leave the party?', `the question keeps the keyboard in ${at} window`)
      await end()
      await read()
      await begin(async () => { await reach('Preferences', backwards); await press('Enter'); await zoe.locator('.sheet').waitFor() })
      assert.equal(await zoe.evaluate(() => !!document.activeElement?.closest('.sheet')), true, `Preferences keep the keyboard in ${at} window`)
      await press('Escape')
      await hears('after Preferences')
    }

    // The guide in a window of its own takes the keyboard along only while the player is there.
    const detach = async () => {
      const [own] = await Promise.all([zoe.waitForEvent('popup'), button(panel, 'Own window').click()])
      await panel.waitFor({ state: 'detached' })
      return own
    }
    // A window gets no styles while the page that opens it has its requests intercepted.
    await zoe.unroute('**/play/**')
    await begin()
    await read()
    const beside = await detach()
    await plays('KeyA', 'after the guide moved to its window')
    await button(zoe, 'Guide').click()
    await zoe.bringToFront()
    await plays('KeyD', 'with the window of the guide still open')
    await button(zoe, 'Guide').focus()
    await press('Enter')
    await zoe.bringToFront()
    await plays('KeyS', 'after the keyboard brought the window forward')
    // Open Preferences come first.
    await button(zoe, 'Preferences').click()
    await button(zoe, 'Guide').click()
    await zoe.bringToFront()
    assert.equal(await zoe.evaluate(() => !!document.activeElement?.closest('.sheet')), true, 'Preferences keep the keyboard')
    await press('Escape')
    await plays('KeyA', 'after Preferences beside the window of the guide')
    await button(zoe, 'Guide').click()
    await beside.close()
    await plays('Space', 'after the window of the guide closed')
    assert.equal(await panel.count(), 0, 'Space does not open the guide again')
    await end()

    // The window goes on where the player was reading.
    await button(await openGame(zoe, 'Echo'), 'Guide').click()
    const top = () => {
      const edge = document.querySelector('.reading')!.getBoundingClientRect().top
      return [...document.querySelectorAll('.entries li')].find(entry => entry.getBoundingClientRect().bottom > edge + 1)?.querySelector('h3')?.textContent
    }
    await panel.getByRole('heading', { name: 'Sound 12', exact: true }).evaluate(name => name.closest('li')!.scrollIntoView())
    assert.equal(await zoe.evaluate(top), 'Sound 12')
    const further = await detach()
    await further.waitForFunction(() => document.querySelector('.reading')?.scrollTop)
    assert.equal(await further.evaluate(top), 'Sound 12')
    // The keys go on there, without a click or a Tab.
    const from = await further.evaluate(() => document.querySelector('.reading')!.scrollTop)
    await further.keyboard.press('PageDown')
    await further.waitForFunction(from => document.querySelector('.reading')!.scrollTop > from, from)
    // The window is gone before the key is up again.
    await Promise.all([further.waitForEvent('close'), further.keyboard.press('Escape').catch(() => {})])
    // In a low window the way to that button leads past nothing that scrolls.
    await zoe.setViewportSize({ width: 720, height: 340 })
    await button(zoe, 'Guide').click()
    await panel.getByRole('heading', { name: 'Sound 12', exact: true }).evaluate(name => name.closest('li')!.scrollIntoView())
    await panel.locator('.reading').focus()
    await reach('Own window', backwards)
    const [low] = await Promise.all([zoe.waitForEvent('popup'), press('Enter')])
    await low.waitForFunction(() => document.querySelector('.reading')?.scrollTop)
    assert.equal(await low.evaluate(top), 'Sound 12')
    await low.close()
    // A browser that blocks the window leaves the reader where they are, with something to read below its notice.
    await zoe.setViewportSize({ width: 1280, height: 800 })
    await button(zoe, 'Guide').click()
    await panel.getByRole('heading', { name: 'Sound 12', exact: true }).evaluate(name => name.closest('li')!.scrollIntoView())
    await zoe.evaluate(() => { const { open } = window; window.open = () => { window.open = open; return null } })
    await button(panel, 'Own window').click()
    await panel.getByText('Your browser blocked the window.').waitFor()
    assert.equal(await zoe.evaluate(top), 'Sound 12', 'the notice takes room above the guide')
    await zoe.setViewportSize({ width: 320, height: 200 })
    await panel.locator('.reading').evaluate(reading => reading.scrollIntoView({ block: 'end' }))
    const visible = await panel.locator('.reading').evaluate(reading => Math.min(innerHeight, reading.getBoundingClientRect().bottom) - Math.max(reading.closest('.guide')!.getBoundingClientRect().top, reading.getBoundingClientRect().top))
    assert.ok(visible > 100, `${visible} pixels of the guide are in view`)
    await button(panel, 'Close').click()
    await zoe.setViewportSize({ width: 1280, height: 800 })
    // Also in a later part of a map, which has parts of its own.
    await button(await openGame(zoe, 'Echo'), 'Guide').click()
    const cliffs = () => { const { top } = document.querySelector('.reading')!.getBoundingClientRect(); return [...document.querySelectorAll('.this-map h3')].filter(name => name.getBoundingClientRect().top <= top + 1).at(-1)?.textContent }
    await panel.locator('.this-map > section', { hasText: 'Cliffs 1' }).evaluate(part => part.scrollIntoView())
    assert.equal(await zoe.evaluate(cliffs), 'Cliffs')
    const mapped = await detach()
    await mapped.waitForFunction(() => document.querySelector('.reading')?.scrollTop)
    assert.equal(await mapped.evaluate(cliffs), 'Cliffs')
    await mapped.close()
    // From the top it starts at the top.
    await button(await openGame(zoe, 'Echo'), 'Guide').click()
    const whole = await detach()
    await whole.waitForFunction(() => document.styleSheets.length > 0)
    assert.equal(await whole.evaluate(() => document.querySelector('.reading')!.scrollTop), 0)
    await whole.close()

    // A host who reads while friends play gets the page back when the next round counts down. Only a panel leaves the seconds in view.
    await button(ada, 'Guide').click()
    await button(guideOf(ada), 'Panel').click()
    await button(guideOf(ada), 'Close').click()
    await openGame(zoe, 'Signal')
    await button(zoe, 'Add Double to the queue').click()
    await ada.getByRole('switch', { name: 'Start the next round automatically' }).check()
    await button(ada, 'Sit out').click()
    await button(ada, 'Launch').click()
    await playing(zoe)
    await ada.setViewportSize({ width: 720, height: 540 })
    await button(ada, 'Guide').click()
    const over = guideOf(ada)
    await over.waitFor()
    for (let taps = 0; taps < 3; taps++) await game(zoe).getByText('Tap').click()
    await over.waitFor({ state: 'detached' })
    assert.ok(await inView(button(ada, 'Stop')))
    assert.equal(await ada.evaluate(() => document.activeElement?.tagName), 'H1')
    assert.ok(await button(ada, 'Guide').isDisabled(), 'it would hide the seconds and Stop')
    // The button of a wide window is still there when that gets narrow.
    await ada.setViewportSize({ width: 1280, height: 800 })
    await button(ada, 'History').click()
    await toPage(ada, 'party')
    assert.ok(await button(ada, 'Guide').isEnabled())
    await ada.setViewportSize({ width: 720, height: 540 })
    await ada.evaluate(() => document.querySelector<HTMLElement>('.to-guide')!.click())
    assert.equal(await over.count(), 0)
    assert.ok(await inView(button(ada, 'Stop')))
    await button(ada, 'Stop').click()
    await button(ada, 'Guide').click()
    await over.waitFor()
  },

  /** The row of tabs, with the keyboard alone and with the pointer. */
  async tabs() {
    const { open } = await serve(4, 'guides'), page = await open('Noor')
    const { press, place, reach } = keyboard(page), all = page.locator('.documents')
    await page.setViewportSize({ width: 1600, height: 900 })
    const names = () => page.getByRole('tab').allTextContents()
    /** What is in view, whether the keyboard is on its tab, and how many tabs the Tab key stops at. */
    const now = async () => [await page.getByRole('tab', { selected: true }).textContent(), await page.evaluate(() => document.activeElement?.matches('[role=tab][aria-selected=true]') ?? false), await page.locator('[role=tab][tabindex="0"]').count()]
    const said = (text: string) => all.getByRole('status').filter({ hasText: text }).first().waitFor({ state: 'attached' })

    await toPage(page, 'games')
    await reach('Signal')
    await press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Signal' })
    await dialog.waitFor()
    assert.equal(await dialog.getAttribute('aria-modal'), 'true')
    assert.ok(await page.evaluate(() => document.activeElement?.closest('.pane') && document.querySelector('.rail')!.closest('[inert]')), 'the keyboard is in the game and nothing behind it answers')
    await reach('Guide')
    await press('Enter')
    await guideOf(page).waitFor()
    assert.deepEqual(await names(), ['Signal', 'Signal guide'])
    for (const name of ['Orbit', 'Echo']) await openGame(page, name)
    assert.deepEqual(await names(), ['Signal', 'Signal guide', 'Orbit', 'Echo'])

    // The arrows go round and show what they reach.
    await reach('Echo', tabKey.replace('Tab', 'Shift+Tab'))
    assert.deepEqual(await now(), ['Echo', true, 1])
    for (const [key, name] of [['ArrowRight', 'Signal'], ['ArrowLeft', 'Echo'], ['Home', 'Signal'], ['End', 'Echo'], ['ArrowLeft', 'Orbit'], ['ArrowLeft', 'Signal guide']] as const) {
      await press(key)
      assert.deepEqual(await now(), [name, true, 1], key)
      const shown = page.getByRole('tabpanel', { name, exact: true })
      await shown.waitFor()
      assert.equal(await page.getByRole('tab', { selected: true }).getAttribute('aria-controls'), await shown.getAttribute('id'))
    }
    await press('Enter')
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.pane')), 'Enter goes into it')
    await reach('Signal guide', tabKey.replace('Tab', 'Shift+Tab'))

    // Another order, which a screen reader hears too. Beyond the end it stays.
    await press('Control+Shift+ArrowRight')
    assert.deepEqual(await names(), ['Signal', 'Orbit', 'Signal guide', 'Echo'])
    await said('Signal guide, 3 of 4')
    await press('Control+Shift+ArrowRight', 'Control+Shift+ArrowRight')
    assert.deepEqual([await names(), await now()], [['Signal', 'Orbit', 'Echo', 'Signal guide'], ['Signal guide', true, 1]])
    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    const middle = async (name: string) => { const { x, y, width, height } = (await tab(name).boundingBox())!; return [x + width / 2, y + height / 2] as const }
    const [fromX, fromY] = await middle('Echo'), [toX] = await middle('Signal')
    await page.mouse.move(fromX, fromY)
    await page.mouse.down()
    await page.mouse.move(toX - 10, fromY, { steps: 12 })
    await page.mouse.up()
    assert.deepEqual(await names(), ['Echo', 'Signal', 'Orbit', 'Signal guide'])
    await said('Echo, 1 of 4')

    // Each way to close one. The next one comes into view and gets the keyboard.
    await tab('Signal').click({ button: 'middle' })
    assert.deepEqual(await names(), ['Echo', 'Orbit', 'Signal guide'])
    await tab('Orbit').click()
    await press('Delete')
    assert.deepEqual([await names(), await now()], [['Echo', 'Signal guide'], ['Signal guide', true, 1]])
    await all.getByTitle('Close Signal guide').click()
    assert.deepEqual([await names(), await now()], [['Echo'], ['Echo', true, 1]])
    await press('Delete')
    await all.waitFor({ state: 'detached' })
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.library')), 'without a tab the keyboard is back in the library')

    // Many tabs scroll in their own row, and the one in view is there as a whole. In a small window a list takes the place of the row.
    await page.setViewportSize({ width: 1080, height: 700 })
    for (const name of ['Signal', 'Orbit', 'Echo']) { await openGame(page, name); if (name !== 'Orbit') await button(page, 'Guide').click() }
    for (const key of ['Home', 'End']) {
      await page.getByRole('tab', { selected: true }).focus()
      await press(key)
      assert.ok(await inView(page.getByRole('tab', { selected: true })), `${key} brings its tab into view`)
      assert.ok(await inView(button(all, 'Close')))
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await all.and(page.locator('[data-at=whole]')).waitFor()
    assert.equal(await page.getByRole('tab').count() + await page.getByRole('group', { name: 'Show in' }).count(), 0)
    const chooser = all.locator('.chooser > button')
    assert.equal(await chooser.textContent(), 'Echo guide5 open')
    await chooser.focus()
    await press('Enter')
    await reach('Close Signal guide')
    await press('Enter')
    assert.equal(await chooser.textContent(), 'Echo guide4 open')
    await all.getByRole('list', { name: 'Open' }).getByRole('button', { name: 'Orbit', exact: true }).click()
    assert.deepEqual([await place(), await chooser.getAttribute('aria-expanded')], ['Orbit4 open', 'false'])
    await page.locator('.pane .game-page[aria-label=Orbit]').waitFor()
    await chooser.click()
    await press('Escape')
    assert.deepEqual([await chooser.getAttribute('aria-expanded'), await all.count()], ['false', 1], 'Escape closes the list first')
    await button(all, 'Close').click()
    await all.waitFor({ state: 'detached' })
  },

  /** Over the page, in its place and beside it. Whoever reads stays where they were. */
  async placement() {
    const { open } = await serve(4, 'guides'), page = await open('Noor')
    const { press, place } = keyboard(page), all = page.locator('.documents')
    const at = () => all.getAttribute('data-at')
    /** The entry at the top of the guide. */
    const top = () => page.evaluate(() => {
      const edge = document.querySelector('.reading')!.getBoundingClientRect().top
      return [...document.querySelectorAll('.reading li h3')].find(name => name.closest('li')!.getBoundingClientRect().bottom > edge + 2)?.textContent
    })
    await page.setViewportSize({ width: 1920, height: 1032 })
    await button(await openGame(page, 'Echo'), 'Guide').click()
    await button(all, 'Sounds').click()
    await heading(page, 'Sound 12').evaluate(name => name.closest('li')!.scrollIntoView())
    assert.equal(await top(), 'Sound 12')
    const stays = async (what: string) => {
      // What the next frame shows counts. Nobody sees the page before that.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await top(), 'Sound 12', what)
    }
    const shows = (to: string) => all.and(page.locator(`[data-at=${to}]`)).waitFor()

    for (const [name, to] of [['Page', 'page'], ['Panel', 'side'], ['Floating', 'window'], ['Panel', 'side']] as const) {
      await button(all, name).click()
      await shows(to)
      assert.deepEqual([await button(all, name).getAttribute('aria-pressed'), await place()], ['true', name])
      // The eye sees which one it is too, under the mouse that pressed it and after that.
      for (const mouse of ['over it', 'away']) {
        if (mouse === 'away') await page.mouse.move(0, 0)
        const looks = (one: string) => button(all, one).evaluate(node => { const { backgroundColor, borderTopColor } = getComputedStyle(node); return [backgroundColor, borderTopColor] })
        const chosen = await looks(name), other = await looks(name === 'Page' ? 'Panel' : 'Page')
        assert.ok(chosen.every((color, index) => color !== other[index]), `${name} shows that it is chosen, mouse ${mouse}: ${chosen} beside ${other}`)
      }
      await stays(`to ${to}`)
    }
    // Another tab and back. Enter gives the keyboard to what had it in there.
    await page.getByRole('tab', { name: 'Echo', exact: true }).click()
    await page.getByRole('tab', { name: 'Echo guide' }).click()
    await stays('another tab')
    await press('Enter')
    assert.equal(await place(), 'Sounds')
    await stays('the keyboard')
    // Too narrow for two, then a small window, and back to the side.
    for (const [width, height, to] of [[1000, 800, 'page'], [390, 844, 'whole'], [700, 360, 'whole'], [1920, 1032, 'side']] as const) {
      await page.setViewportSize({ width, height })
      await shows(to)
      await stays(`${width} x ${height}`)
      assert.equal(await place(), 'Sounds', `the keyboard at ${width} x ${height}`)
    }
    // Closed and opened again.
    await button(all, 'Close').click()
    await all.waitFor({ state: 'detached' })
    await openGame(page, 'Echo')
    await page.getByRole('tab', { name: 'Echo guide' }).click()
    await stays('closed and opened')
    await page.reload()
    await openGame(page, 'Signal')
    assert.equal(await at(), 'side', 'this device keeps the place')

    // Beside the library all of both answers. A press on another game opens it there too.
    await page.locator('.library').getByRole('button', { name: 'Orbit', exact: true }).first().click()
    await page.locator('.pane .game-page[aria-label=Orbit]').waitFor()
    assert.ok(await inView(page.locator('.rail .games')))

    // In the place of the library there is a way back to it.
    await button(all, 'Page').click()
    await shows('page')
    assert.equal(await page.locator('.content').isVisible(), false)
    assert.ok(await inView(page.locator('.rail .games')))
    await button(all, 'Games').click()
    await all.waitFor({ state: 'detached' })
    assert.equal(await place(), 'Orbit')

    // A window closes with Escape and a press beside it. The library keeps its place and the keyboard goes back.
    await page.setViewportSize({ width: 1280, height: 420 })
    const opener = page.locator('.library').getByRole('button', { name: 'Echo', exact: true }).first()
    await opener.click()
    await button(all, 'Floating').click()
    await shows('window')
    await button(all, 'Close').click()
    await opener.scrollIntoViewIfNeeded()
    const scrolled = () => page.evaluate(() => document.querySelector('.content .scroll')?.scrollTop)
    const before = await scrolled()
    for (const way of ['Escape', 'a press']) {
      await opener.click()
      await shows('window')
      if (way === 'Escape') await press('Escape')
      else await page.mouse.click(4, 200)
      await all.waitFor({ state: 'detached' })
      assert.deepEqual([await place(), await scrolled()], ['Echo', before], way)
    }
    // A selection that starts in it and ends beside it closes nothing.
    await opener.click()
    await shows('window')
    const box = (await all.locator('.pitch').boundingBox())!
    await page.mouse.move(box.x + 5, box.y + 5)
    await page.mouse.down()
    await page.mouse.move(4, 200)
    await page.mouse.up()
    assert.equal(await all.count(), 1)
  },

  /** The edge between the library and the panel. */
  async splitter() {
    const { open } = await serve(4, 'guides'), page = await open('Noor')
    const { press } = keyboard(page), all = page.locator('.documents'), edge = page.getByRole('separator', { name: 'Width of the panel' })
    await page.setViewportSize({ width: 1920, height: 1032 })
    await openGame(page, 'Echo')
    await button(all, 'Panel').click()
    await edge.waitFor()
    const at = async () => Number(await edge.getAttribute('aria-valuenow')), limit = async (name: string) => Number(await edge.getAttribute('aria-value' + name))
    const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
    const widths = async () => { const [panel, library] = await Promise.all([all, page.locator('.content')].map(part => part.boundingBox())); return [panel!.width / rem, library!.width / rem, library!.x + library!.width - panel!.x] as const }
    assert.deepEqual([await at(), await edge.getAttribute('aria-orientation')], [40, 'vertical'])
    assert.ok((await edge.boundingBox())!.width >= 12, 'easy to take hold of')
    await edge.focus()
    await press('ArrowLeft', 'ArrowLeft')
    assert.equal(await at(), 44)
    await press('ArrowRight')
    assert.equal(await at(), 42)
    for (const [key, name] of [['Home', 'min'], ['End', 'max']] as const) {
      await press(key)
      assert.equal(await at(), await limit(name))
      const [panel, library, over] = await widths()
      assert.ok(panel >= 23.9 && library >= 38.6 && over <= 1, `${key} leaves both their room: ${panel} and ${library}`)
    }
    // The width follows the hand, and this device keeps it.
    const { x, y, width } = (await edge.boundingBox())!, middle = x + width / 2
    await page.mouse.move(middle, y + 400)
    await page.mouse.down()
    await page.mouse.move(1100, y + 400, { steps: 8 })
    assert.ok(Math.abs((await all.boundingBox())!.x - 1100) <= 2, 'the panel follows the hand')
    await page.mouse.up()
    const kept = await at()
    assert.ok(Math.abs((await all.boundingBox())!.x - 1100) <= 2)
    await page.reload()
    await openGame(page, 'Echo')
    assert.equal(await at(), kept)
    assert.ok(Math.abs((await all.boundingBox())!.x - 1100) <= 2, 'the same width after loading again')
    await edge.dblclick()
    assert.equal(await at(), 40)
  },

  /** What is open fits every window, at every size of the interface. */
  async spacious() {
    const { open } = await serve(4, 'guides'), page = await open('Noor'), all = page.locator('.documents')
    // Another width can turn the row of tabs into a list, or back.
    const settled = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    for (const scale of [undefined, 75, 200]) {
      await page.evaluate(scale => {
        const profile = JSON.parse(localStorage.getItem('gamelobby.profile') ?? '{}')
        localStorage.setItem('gamelobby.profile', JSON.stringify({ ...profile, name: 'Noor', scale }))
      }, scale)
      await page.setViewportSize({ width: 1920, height: 1032 })
      await page.reload()
      await button(await openGame(page, 'Echo'), 'Guide').click()
      for (const [width, height] of [[3840, 1552], [2560, 1392], [1920, 1032], [1366, 720], [1200, 1552], [390, 844], [360, 640]] as const) {
        await page.setViewportSize({ width, height })
        await settled()
        for (const to of ['Floating', 'Page', 'Panel']) {
          const choice = button(all, to)
          // A phone has one place, and the panel needs room for two.
          if (await choice.count() ? await choice.isDisabled() : to !== 'Floating') continue
          if (await choice.count()) await choice.click()
          await settled()
          for (const index of [0, 1]) {
            if (await page.getByRole('tab').count()) await page.getByRole('tab').nth(index).click()
            else {
              await all.locator('.chooser > button').click()
              await all.locator('.chooser li').nth(index).getByRole('button').first().click()
            }
            const where = `${to} at ${width} x ${height}, ${scale ?? 'usual'}, ${index ? 'guide' : 'game'}`
            const out = await page.evaluate(() => {
              const frame = document.querySelector('.frame')!.getBoundingClientRect()
              return [...[...document.querySelectorAll('html, .pane, .reading, .strip')].map(node => node.scrollWidth - node.clientWidth), ...[...document.querySelectorAll('.pane :is(button, p, h2, h3, h4, dd, img)')].filter(node => node.checkVisibility()).map(node => node.getBoundingClientRect().right - frame.right)].filter(over => over > 1)
            })
            assert.deepEqual(out, [], where)
            assert.ok(await inView(button(all, 'Close')), `Close, ${where}`)
          }
        }
      }
    }
  },

  /** The host picks something else while this player reads. What they read stays where it is, and when it is gone the keyboard is still in the guide. */
  async guideFollows() {
    const { create } = await serve(4, 'guides')
    const ada = await create('Ada'), zoe = await invite(ada, 'Zoë')
    const panel = guideOf(zoe), { press, place } = keyboard(zoe)
    const signal = 0, echo = 2
    const part = (name: string) => panel.getByRole('heading', { name, exact: true })
    const read = async () => { await button(zoe, 'Guide').click(); await panel.waitFor() }
    /** How far below the edge of the panel something begins. */
    const below = (name: string) => part(name).evaluate(node => Math.round(node.getBoundingClientRect().top - node.closest('.reading')!.getBoundingClientRect().top))
    async function goTo(name: string) {
      await button(panel, name).click()
      assert.equal(await place(), name)
    }
    /** The keyboard did not fall out of the guide, so Escape closes it. */
    async function escapes(after: string) {
      assert.equal(await zoe.evaluate(() => document.activeElement?.closest('.guide-panel, .documents') ? 'guide' : document.activeElement?.tagName), 'guide', after)
      await press('Escape')
      await panel.waitFor({ state: 'detached' })
    }
    let arrive = () => {}, gate = Promise.resolve()
    await zoe.route('**/play/**', async route => { await gate; await route.continue() })
    for (const [at, width, height] of [['a narrow', 720, 540], ['a wide', 1280, 800], ['a low', 720, 340]] as const) {
      await zoe.setViewportSize({ width, height })
      gate = new Promise(done => { arrive = done })
      await chooseMap(ada, 'Double', signal)
      await read()

      // The map goes and comes back above a part that the whole game shares.
      await goTo('Moves')
      await chooseMap(ada, 'Relay', signal)
      await part('Double').waitFor({ state: 'detached' })
      assert.equal(await place(), 'Moves', `the map went away in ${at} window`)
      await chooseMap(ada, 'Double', signal)
      await part('Double').waitFor()
      assert.equal(await place(), 'Moves', `the map came back in ${at} window`)

      // The part itself goes, and then the whole game.
      await goTo('Double')
      await chooseMap(ada, 'Relay', signal)
      await part('Double').waitFor({ state: 'detached' })
      await escapes(`after its map went away in ${at} window`)
      await read()
      await part('Moves').click()
      await chooseMap(ada, 'Double', echo)
      await part('Sounds').waitFor()
      assert.equal(await zoe.evaluate(() => [...document.querySelectorAll('.guide, .reading')].some(node => node.scrollTop)), false, `another game starts at the top in ${at} window`)
      await escapes(`after another game in ${at} window`)

      // The eye stays where it was as well, whatever happens above it.
      await read()
      await goTo('Sounds')
      await part('Sound 12').evaluate(name => name.closest('li')!.scrollIntoView())
      const before = await below('Sound 12')
      const stays = async (after: string) => assert.ok(Math.abs(await below('Sound 12') - before) <= 1, `${after} in ${at} window moves the page from ${before} to ${await below('Sound 12')}`)
      await chooseMap(ada, 'Relay', echo)
      await part('Double').waitFor({ state: 'detached' })
      await stays('a shorter guide')
      await chooseMap(ada, 'Double', echo)
      await part('Double').waitFor()
      await stays('a longer guide')
      assert.equal(await place(), 'Sounds')
      // A launch draws another page beside the guide.
      await button(ada, 'Launch').click()
      await zoe.locator('.matchbar').waitFor()
      await stays('a launch')
      assert.equal(await place(), 'Sounds', `a launch in ${at} window`)
      arrive()
      await Promise.all([playing(ada), playing(zoe)])
      await button(ada, 'End match').click()
      await button(ada, 'End for everyone?').click()
      await Promise.all([heading(ada, 'Your party').waitFor(), heading(zoe, "Ada's party").waitFor()])
      await read()
      // A mode takes the parts of the map with it, but not what both modes have.
      await part('Depth 9').evaluate(name => name.closest('li')!.scrollIntoView())
      const at9 = await below('Depth 9')
      const mode = ada.locator('#party-mode')
      if (!await mode.isVisible()) await button(ada, 'Change mode').click()
      await mode.selectOption({ label: 'Quiet' })
      await part('Cliffs').waitFor({ state: 'detached' })
      assert.ok(Math.abs(await below('Depth 9') - at9) <= 1, `another mode in ${at} window moves the page from ${at9} to ${await below('Depth 9')}`)
      await mode.selectOption({ label: 'Map default' })
      await part('Cliffs').waitFor()
      // The option they read is gone, and another one has its name. The list stands at the end, so it only reaches the top of a low window.
      await zoe.setViewportSize({ width, height: Math.min(height, 500) })
      await part('Shallow').first().evaluate(name => name.closest('li')!.scrollIntoView())
      await mode.selectOption({ label: 'Quiet' })
      await part('Cliffs').waitFor({ state: 'detached' })
      await zoe.waitForFunction(() => [...document.querySelectorAll('.guide, .reading')].every(node => !node.scrollTop))
      await zoe.setViewportSize({ width, height })
      await mode.selectOption({ label: 'Map default' })
      await part('Cliffs').waitFor()
      // A map that is gone leaves nothing to go on reading, so the guide starts again.
      await part('Cliffs 6').evaluate(name => name.closest('li')!.scrollIntoView())
      await chooseMap(ada, 'Relay', echo)
      await part('Double').waitFor({ state: 'detached' })
      assert.ok(await below('Listen') < height && await below('Listen') > 0, `the guide starts again in ${at} window`)
      await escapes(`at the end in ${at} window`)

      // What the keyboard is on stays too, also when nothing has scrolled yet.
      if (at === 'a narrow') {
        await read()
        await part('Sounds').click()
        assert.equal(await zoe.evaluate(() => document.querySelector('.reading')!.scrollTop), 0)
        const first = await below('Sounds')
        await chooseMap(ada, 'Double', echo)
        await part('Double').waitFor()
        assert.ok(Math.abs(await below('Sounds') - first) <= 1, `the heading goes from ${first} to ${await below('Sounds')}`)
        assert.equal(await place(), 'Sounds')
        await press('Escape')
      }

      // From the library the guide goes along with the party, and the reader goes on.
      await chooseMap(ada, 'Relay', signal)
      await button(await openGame(zoe, 'Echo'), 'Guide').click()
      await goTo('Sounds')
      await part('Sound 12').evaluate(name => name.closest('li')!.scrollIntoView())
      const inLibrary = await below('Sound 12')
      await chooseMap(ada, 'Double', echo)
      await panel.getByText('On this map').waitFor()
      assert.ok(Math.abs(await below('Sound 12') - inLibrary) <= 1, `the choice of the party moves the page from ${inLibrary} to ${await below('Sound 12')} in ${at} window`)
      assert.equal(await place(), 'Sounds')
      await press('Escape')
      await panel.waitFor({ state: 'detached' })
      await toPage(zoe, 'party')
    }
  },

  async keys({ open }) {
    const page = await open('Luc')
    const toKeys = () => toPart(page, 'Controls and mouse', 'Signal')
    await toKeys()
    const tap = page.getByRole('button', { name: /^Jump \(Tap\) in Signal/ })
    async function wheel(x: number, y: number) {
      // WebKit on a Mac sends no wheel to a listener before it has drawn a frame with it.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      await page.mouse.wheel(x, y)
    }
    await tap.click()
    await page.keyboard.press('Escape')
    assert.equal(await tap.textContent(), 'Space', 'nothing of its own yet')
    await tap.click()
    await page.keyboard.press('KeyJ')
    assert.match(await tap.textContent() ?? '', /^J$/)
    await tap.click()
    await tap.click({ button: 'right' })
    assert.equal(await tap.textContent(), 'Right mouse')
    await tap.click()
    await page.evaluate(() => addEventListener('wheel', () => { document.body.dataset.wheel = 'true' }, { capture: true, once: true }))
    await wheel(60, 0)
    await page.locator('body[data-wheel]').waitFor()
    assert.equal(await tap.textContent(), 'Press a key', 'a sideways scroll is no key')
    await wheel(0, 60)
    await tap.filter({ hasText: 'Wheel down' }).waitFor()
    await tap.click()
    await wheel(0, -60)
    await tap.filter({ hasText: 'Wheel up' }).waitFor()
    await tap.click()
    await tap.click({ button: 'right' })
    assert.equal(await tap.textContent(), 'Right mouse')
    // Nobody can keep a wheel down, so an action that lasts waits for something else.
    const lean = page.getByRole('button', { name: /^Crouch \(Lean\) in Signal/ })
    await lean.click()
    await wheel(0, 60)
    await page.getByRole('alert').filter({ hasText: 'Choose a key or button you can hold' }).waitFor()
    await page.keyboard.press('KeyO')
    assert.match(await lean.textContent() ?? '', /^O$/)
    assert.equal(await page.getByRole('alert').count(), 0)
    await button(page, 'General').click()
    await page.getByRole('radio', { name: 'Dark' }).check()
    await page.reload()
    await page.locator('h1').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
    await toKeys()
    assert.equal(await tap.textContent(), 'Right mouse')
    await button(page, 'Restore game defaults').click()
    assert.equal(await tap.textContent(), 'Space')
    assert.match(await tap.getAttribute('aria-label') ?? '', /Space$/)
  },

  /** Each part of Settings is one press away, with any hand and in any window, and opens where the player left it. */
  async sections({ open }) {
    const page = await open('Isa'), { press, reach, place } = keyboard(page)
    const shown = (name: string) => page.locator('.part').getByRole('heading', { name, exact: true }).first().waitFor()
    const current = (list: string) => page.getByRole('navigation', { name: list, exact: true }).locator('[aria-current]').allTextContents()
    await reach('Settings')
    await press('Enter')
    for (const [name, title] of [['Controls and mouse', 'Shooters'], ['Game settings', 'Signal'], ['Downloads', 'Downloads'], ['General', 'General']] as const) {
      await reach(name, name === 'General' ? 'Shift+' + tabKey : tabKey)
      await press('Enter')
      await shown(title)
      assert.deepEqual([await place(), await current('Settings')], [name, [name]], 'the keyboard stays in the list')
    }
    // Every part keeps its own place, also while another page is open.
    await toPart(page, 'Controls and mouse', 'Orbit')
    await shown('Orbit')
    await toPart(page, 'Game settings')
    await shown('Signal')
    await page.locator('.rail .games').click()
    await heading(page, 'Games').waitFor()
    await button(page, 'Settings').click()
    await shown('Signal')
    await button(page, 'Controls and mouse').click()
    assert.deepEqual(await current('Controls for'), ['Orbit'])

    // Another place starts at its top, however far the one before it was scrolled.
    await page.setViewportSize({ width: 1280, height: 420 })
    const scrolled = () => page.locator('.scroll').evaluate(node => node.scrollTop)
    await page.locator('.scroll').evaluate(node => node.scrollTo(0, node.scrollHeight))
    assert.ok(await scrolled() > 100, 'the page is long enough to scroll')
    await page.locator('.sections').getByRole('button', { name: 'Signal' }).evaluate(node => (node as HTMLElement).click())
    await shown('Signal')
    assert.equal(await scrolled(), 0)
    // In a low window everything scrolls together, and it still does.
    await page.setViewportSize({ width: 640, height: 240 })
    const whole = () => page.locator('.content').evaluate(node => node.scrollTop), where = page.getByRole('combobox', { name: 'Controls for' })
    await page.locator('.content').evaluate(node => node.scrollTo(0, node.scrollHeight))
    assert.ok(await whole() > 100, 'the low window is scrolled')
    await where.evaluate((node: HTMLSelectElement) => { node.value = 'orbit'; node.dispatchEvent(new Event('change', { bubbles: true })) })
    await shown('Orbit')
    assert.equal(await whole(), 0)
    await where.selectOption('Signal')

    // A very wide window shows the long table in two halves beside each other, each below its own titles, and the keyboard goes down one and then the other.
    const halves = page.locator('.part .table > .half'), look = () => halves.evaluateAll(all => all.map(half => ({ top: Math.round(half.getBoundingClientRect().top), titles: half.querySelector('.titles')!.checkVisibility() })))
    await page.setViewportSize({ width: 3840, height: 1552 })
    await page.waitForFunction(() => document.querySelector('.part .half')!.getBoundingClientRect().height > 0)
    const [one, other, ...more] = await look()
    assert.deepEqual([more.length, one!.titles, other!.titles, one!.top], [0, true, true, other!.top])
    // Each half counts what the keyboard can reach in it, and says where the keyboard is among that.
    const edges = (to?: 'last') => halves.evaluateAll((all, to) => all.map((half, index) => {
      const stops = [...half.querySelectorAll<HTMLElement>('button, input, select')].filter(stop => stop.checkVisibility() && !stop.matches(':disabled') && stop.tabIndex >= 0)
      if (to && !index) stops.at(-1)!.focus()
      return [stops.indexOf(document.activeElement as HTMLElement), stops.length]
    }), to)
    const [[, count]] = await edges('last') as [[number, number], [number, number]], ends = async () => (await edges()).map(([at]) => at)
    assert.ok(count > 2)
    await page.keyboard.press(tabKey)
    assert.deepEqual(await ends(), [-1, 0], 'from the end of the first half to the start of the second')
    await page.keyboard.press(tabKey.replace('Tab', 'Shift+Tab'))
    assert.deepEqual(await ends(), [count - 1, -1], 'and back')
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.waitForFunction(() => document.querySelector('.part .half')!.getBoundingClientRect().height === 0)
    assert.deepEqual((await look()).map(({ titles }) => titles), [true, false])

    // A narrow window has lists to choose from. The first setting is whole on the smallest phone, above the tabs, and in reach of a finger.
    await page.setViewportSize({ width: 360, height: 640 })
    const section = page.getByRole('combobox', { name: 'Section' })
    assert.ok(!await button(page, 'General').isVisible())
    for (const [name, first] of [['Downloads', '#ahead'], ['General', '#own-name'], ['Game settings', '#signal-player-badge'], ['Controls and mouse', '#own-aim']] as const) {
      await section.focus()
      await section.selectOption(name)
      assert.ok(await section.evaluate(node => node === document.activeElement), 'the keyboard stays in the list')
      const setting = page.locator(`.part ${first}`).first()
      await setting.waitFor()
      assert.ok(await inView(setting), `${name} shows its first setting`)
    }
    // No way back lies under the key beside it.
    for (const width of [360, 320]) {
      await page.setViewportSize({ width, height: 640 })
      for (const column of ['every shooter', 'Signal']) {
        const key = page.getByRole('button', { name: new RegExp(`^Jump \\(Tap\\) in ${column}`) })
        await key.click()
        await page.keyboard.press(column === 'Signal' ? 'KeyO' : 'KeyJ')
        const undo = button(page, `Undo Jump (Tap) in ${column}`)
        await undo.scrollIntoViewIfNeeded()
        assert.ok(await inView(undo), `${await undo.getAttribute('aria-label')} is in reach at ${width}`)
      }
    }

    // What the others see and what stays here are two groups, and say so.
    await section.selectOption('Game settings')
    const groups = (name: string) => page.getByRole('region', { name, exact: true })
    await groups('What others see').getByText('Everyone you play with sees this.').waitFor()
    await groups('Just for you').getByText('Other players don’t see these settings.').waitFor()
    assert.deepEqual([await groups('What others see').locator('[id^=signal]').evaluateAll(all => all.map(one => one.id).filter(id => id.endsWith('badge'))),
      await groups('Just for you').getByRole('spinbutton').evaluateAll(all => all.map(one => one.id))], [['signal-player-badge'], ['signal-local-volume']])
    // From here to the keys of the same game, whatever that list showed last.
    await page.getByRole('combobox', { name: 'Settings for' }).selectOption('Orbit')
    await button(page, 'Keys and mouse in Orbit').click()
    await shown('Orbit')
    await page.locator('#own-boost').waitFor()
  },

  /** The tab of a game leads to its keys, and from there back to where the player was, with the keyboard alone. */
  async tabControls() {
    const { open } = await serve(4, 'guides'), page = await open('Noor')
    const { press, place, reach, back } = keyboard(page), all = page.locator('.documents'), change = 'Change controls of Orbit'
    const tap = page.getByRole('button', { name: /^Jump \(Tap\) in Orbit/ })
    for (const [name, width, height] of [['Floating', 1600, 900], ['Page', 1600, 900], ['Panel', 1920, 1032], ['', 390, 844]] as const) {
      const at = name || 'a small window', beside = name === 'Panel'
      await page.setViewportSize({ width, height })
      await openGame(page, 'Echo')
      await openGame(page, 'Orbit')
      if (name) await button(all, name).click()
      await reach(change)
      await press('Enter')
      await page.locator('#own-title:focus').waitFor()
      assert.equal(await place(), 'Orbit', at)
      assert.equal(await all.count(), beside ? 1 : 0, `what covers Settings makes way in ${at}`)
      assert.equal(await page.evaluate(() => !!document.querySelector('.shell[inert]')), false)
      // A change on the way counts in the tab.
      await tap.press('Enter')
      await press(name === 'Page' ? 'KeyK' : 'KeyJ')
      await tap.filter({ hasText: name === 'Page' ? 'K' : 'J' }).waitFor()
      await back('Back to Orbit')
      assert.ok(await inView(button(page, 'Back to Orbit')), `the way back shows in ${at}`)
      await press('Enter')
      await all.locator('.game-page[aria-label=Orbit]').waitFor()
      await page.waitForFunction(name => document.activeElement?.getAttribute('aria-label') === name, change)
      await all.locator('.keys-of kbd').getByText(name === 'Page' ? 'K' : 'J', { exact: true }).waitFor()
      assert.equal(await page.locator('.rail [aria-current]').getAttribute('class'), 'games', `the library is behind it again in ${at}`)
      // Escape closes it, and the keyboard goes to the game in the library.
      await press('Escape')
      await all.waitFor({ state: 'detached' })
      assert.equal(await place(), 'Orbit', at)
    }
    // Whoever goes there by themselves has no such way back, and a tab that is closed meanwhile opens again.
    await page.setViewportSize({ width: 1920, height: 1032 })
    await openGame(page, 'Orbit')
    await button(all, 'Panel').click()
    await button(page, change).click()
    await button(page, 'Back to Orbit').waitFor()
    await toPage(page, 'games')
    await toPage(page, 'settings')
    assert.equal(await button(page, 'Back to Orbit').count(), 0)
    await button(page, change).click()
    await button(all, 'Close').click()
    await button(page, 'Back to Orbit').click()
    await all.locator('.game-page[aria-label=Orbit]').waitFor()
  },

  /** Settings tells what is here of every game and map, and each can come and go alone. */
  async holdings({ open }) {
    const page = await open('Isa')
    await toDownloads(page)
    const row = page.locator('.part .holding', { hasText: 'Signal' }), map = (name: string) => row.getByRole('listitem').filter({ hasText: name })
    await row.getByText(/ MB, and 2 maps$/).waitFor()
    const unfold = button(page, 'Maps in Signal')
    assert.equal(await unfold.getAttribute('aria-expanded'), 'false')
    await unfold.press('Enter')
    assert.equal(await row.getByRole('listitem').count(), 2)
    await button(page, 'Download Relay').press('Enter')
    await map('Relay').getByText(/ here$/).waitFor()
    await row.getByText(/ here, with 1 of 2 maps$/).waitFor()
    await row.getByText('Downloaded', { exact: true }).waitFor()
    const at = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName)
    assert.equal(await at(), 'Remove Relay', 'the keyboard stays with the map')
    // The map goes, and the game stays. A press on the question that comes first changes nothing yet.
    await page.keyboard.press('Enter')
    await button(page, 'Remove?').waitFor()
    await map('Relay').getByText(/ here$/).waitFor()
    await page.keyboard.press('Enter')
    await button(page, 'Download Relay').waitFor()
    await row.getByText(/ here, without maps$/).waitFor()
    assert.equal(await at(), 'Download Relay', 'the keyboard stays with the map')
    await button(page, 'Remove Signal').press('Enter')
    await button(page, 'Remove?').press('Enter')
    await row.getByText(/ MB, and 2 maps$/).waitFor()
    assert.equal(await at(), 'Download Signal', 'the keyboard stays with the game')
    await page.getByRole('region', { name: 'Downloads' }).getByText('None', { exact: true }).waitFor()
  },

  /** In a low window the last game in the list of controls is still in reach. */
  async settingsLow({ open }) {
    const page = await open('Isa')
    await toPart(page, 'Controls and mouse')
    await page.setViewportSize({ width: 1280, height: 360 })
    const last = page.locator('.sections nav').last().getByRole('button').last()
    await last.scrollIntoViewIfNeeded()
    assert.ok(await inView(last), 'the last game in the list')
    await last.click()
    assert.equal(await last.getAttribute('aria-current'), 'true')
  },

  /** The way to the keys of a game takes its own button away. */
  async settingsToKeys({ open }) {
    const page = await open('Isa')
    await toPart(page, 'Game settings', 'Signal')
    await button(page, 'Keys and mouse in Signal').press('Enter')
    await page.waitForFunction(() => document.activeElement?.id === 'own-title')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Signal')
  },

  /** A map that did not arrive says so, also while the list of maps is folded. */
  async holdingsFailed({ open }) {
    const page = await open('Isa')
    await toDownloads(page)
    const row = page.locator('.part .holding', { hasText: 'Signal' })
    await button(page, 'Download Signal').click()
    await row.getByText('Downloaded', { exact: true }).waitFor()
    let fail = () => {}
    const wait = new Promise<void>(done => { fail = done })
    await page.route('**/files/**', async route => { await wait; await route.abort() })
    await button(page, 'Maps in Signal').click()
    await button(page, 'Download Double').click()
    await button(page, 'Maps in Signal').click()
    fail()
    await row.getByRole('alert').filter({ hasText: 'Double: The download did not finish.' }).waitFor()
    assert.equal(await row.getByText('Downloaded', { exact: true }).count(), 0)
    await page.unroute('**/files/**')
    await button(page, 'Try again: Double').press('Enter')
    await row.getByText(/ here, with 1 of 2 maps$/).waitFor()
    await row.getByText('Downloaded', { exact: true }).waitFor()
    assert.ok(await row.evaluate(row => row.contains(document.activeElement)), 'the keyboard stays with the game')

    // Of all maps together, the one that stopped it has a name here too.
    await button(page, 'Remove Signal').click()
    await button(page, 'Remove?').click()
    await button(page, 'Download Signal').waitFor()
    await page.route('**/play/signal/double/**', route => route.abort())
    await toPage(page, 'games')
    await page.locator('.library').getByRole('button', { name: 'Signal', exact: true }).first().click()
    await page.getByRole('button', { name: /^Download all/ }).click()
    await page.getByRole('alert').filter({ hasText: 'Double: The download did not finish.' }).waitFor()
    await toDownloads(page)
    await row.getByRole('alert').filter({ hasText: 'Double: The download did not finish.' }).waitFor()
    await page.unroute('**/play/signal/double/**')
    await button(page, 'Try again: every map in Signal').press('Enter')
    await row.getByText('Downloaded', { exact: true }).waitFor()
    await row.getByText(/ here, with 2 of 2 maps$/).waitFor()

    // The first map stops the other one too, and then a new try brings both. Without the game itself no map is to blame, and the same button helps.
    for (const game of [true, false]) {
      await button(page, 'Remove Signal').click()
      await button(page, 'Remove?').click()
      await button(page, 'Download Signal').waitFor()
      if (game) {
        await button(page, 'Download Signal').click()
        await row.getByText('Downloaded', { exact: true }).waitFor()
      }
      const maps = await page.evaluate(async () => (await (await fetch('/catalog.json')).json()).games.find((game: { id: string }) => game.id === 'signal').maps) as { id: string; name: string }[]
      const files = `**/play/signal/${maps[0]!.id}/**`
      await page.route(files, route => route.abort())
      await toPage(page, 'games')
      await page.locator('.library').getByRole('button', { name: 'Signal', exact: true }).first().click()
      await page.getByRole('button', { name: /^Download (all|the rest)/ }).click()
      const message = `${game ? `${maps[0]!.name}: ` : ''}The download did not finish.`
      await page.getByRole('alert').filter({ hasText: message }).waitFor()
      await toDownloads(page)
      assert.equal(await row.getByRole('alert').innerText(), message)
      await page.unroute(files)
      await button(page, 'Try again: every map in Signal').press('Enter')
      await row.getByText(/ here, with 2 of 2 maps$/).waitFor()
    }
  },

  /** One choice for a kind reaches its games. A game can differ, and says so. */
  async controls({ open }) {
    const page = await open('Isa')
    await button(page, 'Settings').click()
    await button(page, 'Controls and mouse').click()
    await heading(page, 'Shooters').waitFor()
    const go = (name: string) => page.getByRole('navigation', { name: 'Controls for' }).getByRole('button', { name: new RegExp(`^${name}`) }).click()
    const key = (name: string) => page.getByRole('button', { name: new RegExp('^' + name.replace(/[()]/g, '\\$&')) })
    const press = async (name: string, code: string) => { await key(name).click(); await page.keyboard.press(code) }
    const shows = async (name: string, text: string) => assert.equal(await key(name).textContent(), text, name)
    const wheel = async (name: string) => {
      await key(name).click()
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      await page.mouse.wheel(0, 60)
    }

    const local = async (gameName: string) => {
      const shown = await page.evaluate(() => JSON.parse(localStorage.getItem('gamelobby.profile')!).games)
      return { base: shown['@shooter']?.local, own: shown[gameName]?.local }
    }
    await press('Jump in every shooter', 'KeyJ')
    for (const name of ['Signal', 'Orbit']) {
      await go(name)
      await shows('Jump (Tap) in every shooter', 'J')
      await shows(`Jump (Tap) in ${name}, as in the first column`, 'J')
    }
    // The row says which shared control it is. What only this game has is a group by itself, with one key under its own name.
    const row = (id: string) => page.locator('.bind', { has: page.locator('#' + id) })
    assert.equal(await row('own-tap').locator('div > span').first().innerText(), 'Jump (Tap)')
    assert.equal(await row('own-aim').locator('div > span').first().innerText(), 'Mouse sensitivity')
    const alone = page.getByRole('region', { name: 'Only in Orbit' })
    assert.deepEqual(await alone.getByRole('button').evaluateAll(all => all.map(one => one.getAttribute('aria-label'))), ['Boost: B'])
    const left = async (id: string) => Math.round((await page.locator(id).boundingBox())!.x)
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await left('#own-boost'), await left('#own-tap'), `below the name of the game at ${width}`)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    // An exception stays one when the base moves on. Its own button ends it, and the keyboard stays there.
    await press('Jump (Tap) in Orbit', 'KeyO')
    await go('Shooters')
    await page.getByText('O in Orbit.', { exact: true }).waitFor()
    await wheel('Jump in every shooter')
    await key('Jump in every shooter').filter({ hasText: 'Wheel down' }).waitFor()
    await wheel('Crouch in every shooter')
    await page.getByRole('alert').filter({ hasText: 'Choose a key or button you can hold' }).waitFor()
    await page.keyboard.press('Escape')
    await shows('Crouch in every shooter', 'C')
    await go('Orbit')
    await shows('Jump (Tap) in Orbit', 'O')
    await page.getByText('Orbit starts with L.').waitFor()
    await button(page, 'Undo Jump (Tap) in Orbit').click()
    await shows('Jump (Tap) in Orbit, as in the first column', 'Wheel down')
    await page.locator('#own-tap:focus').waitFor()
    assert.deepEqual(await local('orbit'), { base: { jump: 'WheelDown' }, own: { tap: null } }, 'only what the player chose is stored')

    // Whoever set up one game first gives its choices to all of them. The others follow, and hear it beforehand.
    await press('Jump (Tap) in Orbit', 'KeyP')
    await page.getByText('This also changes Signal. What a game has of its own stays.').waitFor()
    await button(page, 'Use these for every shooter').click()
    await page.locator('#own-title:focus').waitFor()
    await shows('Jump (Tap) in Orbit, as in the first column', 'P')
    await shows('Jump (Tap) in every shooter', 'P')
    assert.equal(await button(page, 'Use these for every shooter').count(), 0)
    assert.deepEqual(await local('orbit'), { base: { jump: 'KeyP' }, own: { tap: null } })
    await go('Shooters')
    await wheel('Jump in every shooter')
    await key('Jump in every shooter').filter({ hasText: 'Wheel down' }).waitFor()

    // The base meets an action that one game has alone. Nothing is refused, and one press gives that action the free key.
    await go('Shooters')
    await press('Jump in every shooter', 'KeyB')
    await page.getByText('Same key as Boost in Orbit.').waitFor()
    await go('Orbit')
    assert.equal(await page.getByText('Same key as').count(), 2, 'on both rows')
    await button(page, 'Give Wheel down to Boost').first().click()
    await page.getByText('Same key as').first().waitFor({ state: 'detached' })
    await shows('Boost', 'Wheel down')
    await shows('Jump (Tap) in every shooter', 'B')

    // Both of them follow the kind, so its page solves it for all, and says so.
    await go('Shooters')
    await press('Jump in every shooter', 'KeyL')
    // Move on as soon as the repair is drawn. It must not take the keyboard back on the next turn.
    const keepsFocus = await button(page, 'Give B to Crouch in every shooter').first().evaluate(async repair => {
      ;(repair as HTMLButtonElement).click()
      await Promise.resolve()
      const dpi = document.getElementById('mouse-dpi')!
      dpi.focus()
      await new Promise(resolve => setTimeout(resolve, 0))
      return document.activeElement === dpi
    })
    assert.ok(keepsFocus, 'the next field keeps the keyboard after a repair')
    await shows('Crouch in every shooter', 'B')
    assert.equal(await page.getByText('Same key as').count(), 0)
    const aim = page.getByRole('spinbutton', { name: 'Mouse sensitivity in every shooter' })
    await aim.fill('2.5')
    await aim.press('Enter')
    // What somebody types stays, whatever else the page has to show meanwhile.
    await page.getByLabel('Mouse DPI').pressSequentially('4')
    await page.evaluate(() => void dispatchEvent(new StorageEvent('storage', { key: 'gamelobby.profile' })))
    await page.waitForTimeout(100)
    await page.getByLabel('Mouse DPI').pressSequentially('00')
    await page.getByLabel('Mouse DPI').press('Enter')
    await page.getByText('A full turn takes 41.6 cm.').waitFor()
    await page.reload()

    // A change beside the round reaches the game that runs, and counts for this game alone.
    await createParty(page, 'Orbit')
    await button(page, 'Launch').click()
    await playing(page)
    const hears = async (wanted: object) => {
      for (const [id, value] of Object.entries(wanted)) await game(page).locator(`body[data-local*='"${id}":${JSON.stringify(value)}']`).waitFor()
    }
    await hears({ tap: 'KeyL', lean: 'KeyB', aim: 2.5, boost: 'WheelDown' })
    await button(page, 'Preferences').click()
    await press('Jump (Tap):', 'KeyK')
    await hears({ tap: 'KeyK', lean: 'KeyB' })
    await button(page, 'Use base').click()
    await hears({ tap: 'KeyL', boost: 'WheelDown' })
    // The button is gone. The keyboard is still in the panel, so Escape closes it.
    const sheet = page.getByRole('complementary', { name: 'Preferences' })
    await page.locator('#match-title:focus').waitFor()
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'detached' })
    await button(page, 'Preferences').click()
    await button(page, 'Restore game defaults').click()
    await hears({ tap: 'Space', lean: 'KeyL', aim: 1.25, boost: 'KeyB' })
    await page.locator('#match-title:focus').waitFor()
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'detached' })
    assert.deepEqual((await local('orbit')).own, { tap: 'Space', lean: 'KeyL', aim: 1.25, boost: null })
  },

  /** Controls where more than one game or window is involved. */
  async controlsShared({ open, base }) {
    const page = await open('Isa')
    const aim = (page: Page, name: string) => page.getByRole('spinbutton', { name: `Mouse sensitivity in ${name}` })
    const enter = async (field: Locator, value: string) => { await field.fill(value); await field.press('Enter') }
    const go = (page: Page, name: string) => page.getByRole('navigation', { name: 'Controls for' }).getByRole('button', { name: new RegExp(`^${name}`) }).click()
    const settings = async (page: Page, name: string) => {
      await button(page, 'Settings').click()
      await button(page, 'Controls and mouse').click()
      await go(page, name)
    }
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('gamelobby.profile')!).games)
    const store = (games: object) => page.evaluate(games => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Isa', games })), games)

    // This window has not heard of the last change in the other one. What its player chose is an exception all the same.
    const deaf = await page.context().newPage(), other = await page.context().newPage()
    await deaf.addInitScript(() => addEventListener('storage', event => event.stopImmediatePropagation(), true))
    for (const window of [deaf, other]) await window.goto(base)
    await settings(page, 'Shooters')
    await settings(deaf, 'Orbit')
    await settings(other, 'Orbit')
    await enter(aim(page, 'every shooter'), '2.5')
    await enter(aim(deaf, 'Orbit'), '2.5')
    await enter(aim(deaf, 'every shooter'), '3')
    assert.equal(await aim(deaf, 'Orbit').inputValue(), '2.5')
    assert.deepEqual((await stored()).orbit.local, { aim: 2.5 })
    // The others hear it at once, also a game that runs.
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#every-sensitivity')?.value === '3')
    await page.getByText('2.5 in Orbit.').waitFor()
    await other.waitForFunction(() => document.querySelector<HTMLInputElement>('#own-aim')?.value === '2.5')
    // Two windows can be two players, so each keeps its name.
    await button(page, 'General').click()
    await page.locator('#own-name').fill('Noor')
    await button(page, 'Controls and mouse').click()
    await enter(aim(page, 'every shooter'), '3.5')
    await other.waitForFunction(() => document.querySelector<HTMLInputElement>('#every-sensitivity')?.value === '3.5')
    await button(other, 'General').click()
    assert.equal(await other.locator('#own-name').inputValue(), 'Isa')
    await createParty(other, 'Signal')
    await button(other, 'Launch').click()
    await playing(other)
    await game(other).locator(`body[data-local*='"aim":3.5']`).waitFor()
    await enter(aim(page, 'every shooter'), '4')
    await game(other).locator(`body[data-local*='"aim":4']`).waitFor()
    // What a window could not store still counts in it, whatever another one stores.
    await refusing(other)('setItem', true)
    await button(other, 'Preferences').click()
    await other.getByRole('button', { name: /^Jump \(Tap\):/ }).click()
    await other.keyboard.press('KeyJ')
    await game(other).locator(`body[data-local*='"tap":"KeyJ"']`).waitFor()
    await enter(aim(page, 'every shooter'), '5')
    await game(other).locator(`body[data-local*='"aim":5']`).waitFor()
    assert.match(await game(other).locator('body').getAttribute('data-local') ?? '', /"tap":"KeyJ"/)
    await other.close()
    await deaf.close()

    // A swap for every shooter would give Orbit a new conflict, so it stays with the game that has the first one.
    await store({ '@shooter': { local: { jump: 'KeyL' } }, orbit: { local: { tap: 'KeyO', boost: 'Space' } } })
    await page.reload()
    await settings(page, 'Shooters')
    await page.getByText('Same key as Crouch (Lean) in Signal.').waitFor()
    await button(page, 'Give Space to Crouch (Lean) in Signal').first().click()
    await page.getByText('Same key as').first().waitFor({ state: 'detached' })
    const now = await stored()
    assert.deepEqual([now['@shooter'].local, now.signal.local, now.orbit.local], [{ jump: 'KeyL' }, { lean: 'Space' }, { tap: 'KeyO', boost: 'Space' }])
    await go(page, 'Orbit')
    assert.equal(await page.getByText('Same key as').count(), 0)

    // The page of one game tells of the others before and after a change for all, and repairs only its own game.
    await store({ '@shooter': { local: { jump: 'KeyK' } } })
    await page.reload()
    await settings(page, 'Signal')
    await page.getByText('The first column also changes Orbit.').waitFor()
    await page.getByRole('button', { name: /^Jump \(Tap\) in every shooter/ }).click()
    await page.keyboard.press('KeyB')
    await page.getByText('Same key as Boost in Orbit.').waitFor()
    await button(page, 'See Shooters').click()
    await page.locator('#every-jump:focus').waitFor()
    await button(page, 'Give K to Boost in Orbit').waitFor()
    await go(page, 'Signal')
    await page.getByRole('button', { name: /^Jump \(Tap\) in every shooter/ }).click()
    await page.keyboard.press('KeyL')
    // The same clash in both games is one line, with the way to solve it here and the way to the other.
    await page.getByText('Also in Orbit.').first().waitFor()
    assert.equal(await page.locator('.bind .mistake').count(), 2, 'one line on each of both rows')
    await button(page, 'Give B to Crouch (Lean)').first().click()
    await page.locator('#own-lean:focus, #own-tap:focus').waitFor()
    assert.deepEqual([(await stored())['@shooter'].local, (await stored()).signal.local], [{ jump: 'KeyL' }, { lean: 'KeyB' }])
    // Typing the number that shows is a choice. Looking at it is none.
    await aim(page, 'Signal').focus()
    await page.keyboard.press('Tab')
    assert.deepEqual((await stored()).signal.local, { lean: 'KeyB' })
    await enter(aim(page, 'Signal'), '1.25')
    await button(page, 'Undo Mouse sensitivity in Signal').waitFor()
    assert.deepEqual((await stored()).signal.local, { lean: 'KeyB', aim: 1.25 })

    // Taking a choice back can make a conflict as well. Both pages tell where.
    await store({ '@shooter': { local: { jump: 'KeyJ' } }, orbit: { local: { boost: 'Space' } } })
    await page.reload()
    await settings(page, 'Signal')
    await button(page, 'Undo Jump (Tap) in every shooter').click()
    await page.getByText('Same key as Boost in Orbit.').waitFor()
    await button(page, 'See Shooters').click()
    await page.getByText('Same key as Boost in Orbit.').waitFor()
    // A narrow window has a list instead, and it also tells how much a game has of its own.
    await page.setViewportSize({ width: 320, height: 640 })
    await refusedWhole(page, page.locator('#every-crouch'))
    await page.getByRole('combobox', { name: 'Controls for' }).selectOption('Orbit (1 of its own)')
    await heading(page, 'Orbit').waitFor()
    await refusedWhole(page, page.locator('#own-lean'))
    await page.setViewportSize({ width: 1280, height: 800 })

    // A choice that no game can use any more is still there, says why, and has its way back.
    await store({ '@shooter': { local: { crouch: 'WheelUp' } } })
    await page.reload()
    await settings(page, 'Shooters')
    await page.getByText('Signal cannot use Wheel up and uses L.').waitFor()
    await page.getByText('Orbit cannot use Wheel up and uses L.').waitFor()
    await go(page, 'Orbit')
    await page.getByText('Orbit cannot use Wheel up and uses L.').waitFor()
    await go(page, 'Shooters')
    await button(page, 'Undo Crouch in every shooter').click()
    await page.getByText('L in Signal and L in Orbit.').waitFor()
    assert.deepEqual((await stored())['@shooter'].local, { crouch: null })
    await enter(aim(page, 'every shooter'), '2')
    await button(page, 'Restore defaults').click()
    await page.locator('#every-title:focus').waitFor()
  },

  /** Two games that call different actions the same, and one that cannot use the key of the other. */
  async controlsApart({ open, base }) {
    const page = await open('Isa')
    await page.route('**/catalog.json', async route => {
      const answer = await route.fetch(), catalog = await answer.json()
      for (const game of catalog.games) for (const field of game.localSettings) {
        if (field.id === 'lean') Object.assign(field, { label: 'Slide', shared: game.id === 'orbit' ? 'sprint' : 'crouch' })
        if (field.id === 'tap' && game.id === 'orbit') field.hold = true
      }
      // Lean is the last of eleven keys here.
      const signal = catalog.games.find(({ id }: { id: string }) => id === 'signal')
      signal.localSettings = [...Array.from({ length: 9 }, (_, n) => ({ id: `extra${n}`, label: `Extra ${n}`, kind: 'key', default: `Numpad${n}` })), ...signal.localSettings]
      await route.fulfill({ response: answer, json: catalog })
    })
    const put = (games: object) => page.evaluate(games => localStorage.setItem('gamelobby.profile', JSON.stringify({ name: 'Isa', games })), games)
    const go = async (games: object, name: string) => {
      await put(games)
      await page.goto(base)
      await button(page, 'Settings').click()
      await button(page, 'Controls and mouse').click()
      await page.getByRole('navigation', { name: 'Controls for' }).getByRole('button', { name: new RegExp('^' + name) }).click()
    }
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('gamelobby.profile')!).games)
    await go({ '@shooter': { local: { jump: 'KeyL' } } }, 'Shooters')
    await page.getByText('Same key as Crouch (Slide) in Signal.').waitFor()
    await page.getByText('Same key as Sprint (Slide) in Orbit.').waitFor()
    await button(page, 'Give Space to Crouch in every shooter').first().click()
    await button(page, 'Give Space to Sprint in every shooter').first().click()
    await page.getByText('Same key as').first().waitFor({ state: 'detached' })
    assert.deepEqual((await stored())['@shooter'].local, { jump: 'KeyL', crouch: 'Space', sprint: 'Space' })

    await go({ signal: { local: { tap: 'WheelUp', aim: 2 } } }, 'Signal')
    await page.getByText('This also changes Orbit. What a game has of its own stays. Jump (Tap) stays in Signal only. Orbit cannot use Wheel up.').waitFor()
    await button(page, 'Use these for every shooter').click()
    await page.locator('#own-title:focus').waitFor()
    const { '@shooter': every, signal } = await stored()
    assert.deepEqual([every.local, signal.local], [{ sensitivity: 2 }, { tap: 'WheelUp', aim: null }])

    // In a party the first keys show, and with them whatever the player changed, also for every shooter.
    const shown = async (games: object) => {
      await put(games)
      await page.goto(base)
      await createParty(page, 'Signal')
      await page.getByRole('radio', { name: 'You' }).check()
      await page.locator('#local-extra0').waitFor()
      return page.locator('#local-lean').count()
    }
    assert.equal(await shown({}), 0)
    await button(page, 'Leave').click()
    await button(page, 'Leave the party?').click()
    assert.equal(await shown({ '@shooter': { local: { crouch: 'KeyN' } } }), 1)
    assert.equal(await page.locator('#local-lean').textContent(), 'N')
  },

  /** A conflict far down the list is solved beside a round, with the keyboard alone. The row stays, and Escape still closes the panel. */
  async controlsPanel() {
    const host = await serve(4, 'many')
    const page = await host.create('Isa')
    const { press } = keyboard(page), sheet = page.getByRole('complementary', { name: 'Preferences' })
    await button(page, 'Launch').click()
    await playing(page)
    await button(page, 'Preferences').focus()
    await press('Enter')
    await sheet.waitFor()
    const last = page.locator('#match-extra9')
    assert.equal(await last.count(), 0, 'only the first ones show')
    await page.locator('#match-tap').focus()
    await press('Enter')
    await page.keyboard.press('Digit9')
    await last.waitFor()
    const row = page.locator('.bind', { has: last })
    await row.getByRole('button', { name: 'Give Space to Extra 9' }).focus()
    await press('Enter')
    await page.locator('#match-extra9:focus').waitFor()
    await page.getByText('Same key as').first().waitFor({ state: 'detached' })
    assert.equal(await last.textContent(), 'Space')
    await page.setViewportSize({ width: 320, height: 640 })
    await refusedWhole(page, page.locator('#match-lean'))
    await press('Escape')
    await sheet.waitFor({ state: 'detached' })
    await host.close()
  },

  /** Friends join, look around, finish a round, play again and leave. Nobody has a mouse. */
  async handsfree({ base, open }) {
    const host = keyboard(await open()), page = host.page
    const toParty = async ({ page, press, back, reach }: typeof host) => {
      await back('Party')
      await press('Enter')
      await reach('player-name')
    }
    await toParty(host)
    await page.keyboard.type('Bo')
    await host.reach('Create party')
    await host.press('Enter')
    await heading(page, 'Your party').waitFor()
    await host.reach('Signal, 1 to 8 players')
    await host.press('Enter')
    await button(page, 'Launch').waitFor()
    assert.equal(await host.place(), 'Your party', 'the choice is made, and the keyboard is at the top of the party')
    const link = await page.getByLabel('Invite link').inputValue()

    // One friend opens the link, the other one pastes it on the first page.
    const zoe = keyboard(await open('', link)), kai = keyboard(await open('', base))
    await zoe.page.locator('#player-name:focus').waitFor()
    await zoe.page.keyboard.type('Zoë')
    await zoe.press('Enter')
    await toParty(kai)
    await kai.page.keyboard.type('Kai')
    await kai.reach('Invitation link')
    await kai.page.keyboard.insertText(link)
    await kai.press('Enter')
    for (const { page, place } of [zoe, kai]) {
      await heading(page, "Bo's party").waitFor()
      assert.equal(await place(), "Bo's party", 'reading starts at the party')
    }
    await page.locator('.members .name', { hasText: 'Kai' }).waitFor()

    // Looking at another page and back. The keyboard stays on the button that did it.
    await kai.back('History')
    await kai.press('Enter')
    await heading(kai.page, 'History').waitFor()
    await kai.page.locator('.rail .history:focus').waitFor()
    await kai.back('Party3')
    await kai.press('Enter')
    await heading(kai.page, "Bo's party").waitFor()
    await kai.page.locator('.rail .party:focus').waitFor()

    const all = [host, zoe, kai]
    async function round(start: string) {
      await host.reach(start)
      await host.press('Enter')
      await Promise.all(all.map(({ page }) => playing(page)))
      for (const { page } of all) await page.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
    }
    async function back() {
      await heading(page, 'Your party').waitFor()
      for (const { page } of [zoe, kai]) await heading(page, "Bo's party").waitFor()
      for (const { page, place } of all) assert.equal(await place(), await page.locator('h1').innerText(), 'the keyboard is back at the party')
    }
    await round('Launch')
    // The keys belong to the game straight away. Its first button scores.
    await zoe.press(tabKey)
    for (let i = 1; i <= 3; i++) {
      await zoe.press('Enter')
      if (i < 3) await game(zoe.page).locator(`body[data-score="${i}"]`).waitFor()
    }
    await back()
    await heading(page, 'Zoë wins').waitFor()

    await round('Rematch')
    await host.back('End match')
    await host.press('Enter')
    await button(page, 'End for everyone?').waitFor()
    await host.press('Enter')
    await back()

    await kai.reach('Leave')
    await kai.press('Enter')
    await button(kai.page, 'Leave the party?').waitFor()
    await kai.press('Enter')
    await heading(kai.page, 'Games').waitFor()
    assert.notEqual(await kai.place(), '', 'the keyboard has a place on the first page')
    await page.locator('.members .name', { hasText: 'Kai' }).waitFor({ state: 'detached' })
  },

  /** From a cold start to a running match without a mouse. */
  async keyboard({ open }) {
    const page = await open(), { press, reach } = keyboard(page)
    await reach('Signal')
    await press('Enter')
    await reach('Create party')
    await press('Enter')
    await page.locator('#question-name:focus').waitFor()
    await page.keyboard.type('Bo')
    await press('Enter')
    await heading(page, 'Your party').waitFor()
    await reach('Change game or map')
    await press('Enter')
    await page.getByRole('dialog').waitFor()
    await press('ArrowDown', 'Enter')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await heading(page, 'Double').first().waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Change game or map', 'focus returns to the opener')
    await reach('Launch')
    await press('Enter')
    await playing(page)
  }
}

const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7).split(',')
const unknown = only?.filter(name => !Object.hasOwn(scenarios, name))
if (unknown?.length) {
  console.error(`No scenario is called "${unknown.join('", "')}". Choose from ${Object.keys(scenarios).join(', ')}.`)
  process.exit(2)
}
const chosen = Object.keys(scenarios).filter(name => !only || only.includes(name))
// Desktop Chrome gives a sandboxed game its own process. Emulating 125%
// only in the page can shrink even an empty 1280px frame to 1024px there.
// Run that scenario last, with the same density in the browser and the page.
const dense = (name: string) => engine === 'chromium' && name === 'scaleGame'
chosen.sort((a, b) => Number(dense(a)) - Number(dense(b)))
const lateInventory = process.argv.includes('--late-inventory')
if (lateInventory && !chosen.includes('modeInventory')) {
  console.error('--late-inventory requires the modeInventory scenario.')
  process.exit(2)
}
const bad: string[] = []
async function check(name: string) {
  failed = false
  try {
    await scenarios[name]!(await serve())
  } catch (error) {
    failed = true
    console.error('ERROR', name, error)
  }
  await release()
  // An error that is there already still counts, and so does a stop during the clean-up.
  await turn()
  if (halt || !browser.isConnected()) failed = true
  if (failed) bad.push(name)
  console.log(failed ? 'FAIL ' : 'PASS ', name)
}

let next = 0
try {
  await prepare()
  // Use one browser at a time. Capturing the mouse needs the focus, and
  // Firefox can lose clicks when another window opens during a press.
  while (next < chosen.length && !halt) {
    const high = dense(chosen[next]!)
    if (next) {
      await attempt('Closing the browser', async () => closeBrowser())
      if (halt) break
    }
    browser = await launch({
      handleSIGHUP: false, handleSIGINT: false, handleSIGTERM: false,
      args: high ? ['--force-device-scale-factor=1.25'] : []
    })
    while (next < chosen.length && dense(chosen[next]!) === high && !halt && browser.isConnected()) await check(chosen[next++]!)
    if (!browser.isConnected()) halt ||= 'The browser is gone.'
  }
} catch (error) {
  halt ||= 'It could not start.'
  console.error('ERROR', error)
}
failed = !!halt
if (halt) console.error('STOP ', halt, 'Not run:', chosen.slice(next).join(', ') || 'none')
await release()
await attempt('Closing the browser', async () => closeBrowser())
removing = true
await attempt('Removing the files', () => rm(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
await turn()
process.exit(signalled ? 128 + constants.signals[signalled] : failed || bad.length ? 1 : 0)
