import assert from 'node:assert/strict'
import { chromium, firefox, webkit } from 'playwright-core'
import { join, dirname } from 'node:path'
import { appendFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { stage } from '../../scripts/stage.ts'
import { fileURL } from '../../shared/package.ts'
import { scoreTable } from '../play/seat.mjs'
import { checkWebKitPointer } from '../play/pointer.ts'
import { testChannel } from '../play/chromium.ts'
import { openParty } from '../play/party.mjs'
import { host } from '../host.mjs'
import { beginGameBuild } from '../../sdk/build.mjs'
import { preparation } from './preparation.mjs'
import { authorChecks } from './verify.mjs'
import { makeFixture } from './fixture.ts'
import { restart } from './restart.mjs'
import { cacheInventory, overlappingReleases } from './storage.mjs'
import { createParty, enterName, nameField } from '../app/steps.ts'

const scratch = await realpath(tmpdir())
const temp = await mkdtemp(join(scratch, 'gamelobby-test-'))
const out = join(temp, 'dist')
let browser, service, page
const button = name => page.getByRole('button', { name, exact: true })
const visited = []
const faults = []
const engine = process.env.BROWSER || 'chromium'
let pointerAvailable = true

async function corrupt(file) {
  await page.evaluate(({ digest, bytes }) => new Promise((resolve, reject) => {
    const request = indexedDB.open('gamelobby-packages-v2')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const tx = request.result.transaction('files', 'readwrite')
      tx.objectStore('files').put(new ArrayBuffer(bytes), [digest, bytes])
      tx.oncomplete = () => { request.result.close(); resolve() }
      tx.onabort = () => reject(tx.error)
    }
  }), file)
}

async function play(game, map, action, changeVolume = false) {
  await button(action).click()
  const entered = page.frameLocator('iframe').locator('body[data-started=true]')
  await entered.waitFor()
  const frame = page.frames().find(f => f.url().endsWith('/play/' + game + '/' + map + '/'))
  assert.ok(frame)
  // A keyboard game should be playable without a preliminary click in the frame.
  await page.keyboard.press('ArrowRight')
  await frame.waitForFunction(() => document.body.dataset.key === 'ArrowRight')
  const d = await entered.evaluate(el => ({ ...el.dataset }))
  assert.equal(d.core, game + ' core')
  assert.equal(d.side, map + ' data')
  assert.equal(d.map, map)
  assert.equal(d.denied, 'true')
  assert.equal(d.game, game)
  assert.equal(JSON.parse(d.player).badge, 'sky')
  assert.equal(JSON.parse(d.rules).goal, 3)
  assert.equal(JSON.parse(d.local).tap, 'Space')
  assert.equal(await frame.evaluate(() => self.origin), 'null')
  assert.equal(await frame.evaluate(() => document.referrer), '')
  assert.equal(await frame.evaluate(() => {
    try { return parent.document.title } catch (e) { return e.name }
  }), 'SecurityError')
  assert.equal(await frame.evaluate(() => {
    try { return localStorage.length } catch (e) { return e.name }
  }), 'SecurityError')

  const expectedVolume = changeVolume || game !== 'signal' ? 0.5 : 0.6
  assert.equal(JSON.parse(d.local).volume, expectedVolume)
  if (changeVolume) {
    await button('Preferences').click()
    await page.getByRole('spinbutton', { name: 'Volume' }).press('ArrowUp')
    await frame.waitForFunction(() => JSON.parse(document.body.dataset.local).volume === 0.6)
    await button('Close').click()
    // The lobby restores focus on the next task for Firefox keyboard handlers.
    await page.waitForFunction(() => document.activeElement?.tagName === 'IFRAME')
    await page.keyboard.press('Space')
    await frame.waitForFunction(() => document.body.dataset.key === 'Space')
    if (!pointerAvailable) {
      console.log('SKIP  This WebKit build denied pointer capture even outside the game.')
    } else {
      await page.bringToFront()
      await frame.getByRole('button', { name: 'Capture' }).click()
      await frame.waitForFunction(() => !!document.pointerLockElement)
      await page.locator('#app[hidden]').waitFor({ state: 'attached' })
      await page.keyboard.press('KeyW')
      await frame.waitForFunction(() => document.body.dataset.key === 'KeyW')
      await frame.evaluate(() => document.exitPointerLock())
      await button('Preferences').waitFor()
      console.log('PASS  Pointer capture and release.')
    }
  }
  const tap = frame.getByRole('button', { name: 'Tap' })
  await tap.click()
  await frame.waitForFunction(wanted => document.body.dataset.score === wanted, map === 'relay' ? '1' : '2')
  assert.equal(await entered.getAttribute('data-sender'), 'server')
  if (map === 'relay') await tap.click()
  await tap.click()
  await button('Rematch').waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  const table = scoreTable(page)
  await table.waitFor()
  assert.equal(await table.getByRole('columnheader', { name: 'Taps' }).count(), 1)
  assert.equal(await table.getByRole('columnheader', { name: 'Bonus' }).count(), map === 'double' ? 1 : 0)
}

async function changeMap(index) {
  await button(/^Change (game or )?map$/).click()
  const picker = page.getByRole('dialog')
  await picker.getByRole('radio').nth(index).check({ force: true })
  await button('Use this map').click()
  await button('Launch').waitFor()
}

// Keep one real request open from Settings until the game starts to fetch its map.
// The lobby must neither cancel the first request nor send a second one.
async function overlap() {
  const { core, map } = await (await fetch(service.base + 'play/signal/relay/package.json')).json()
  const held = fileURL(core[0].digest)
  const release = Promise.withResolvers()
  const requests = []
  page = await browser.newPage()
  page.setDefaultTimeout(12_000)
  page.on('pageerror', e => faults.push(e.message))
  page.on('request', r => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/files/')) requests.push(path)
  })
  await page.route('**' + held, async route => {
    await release.promise
    await route.continue()
  })
  try {
    await page.goto(service.base)
    await enterName(page, 'Piper')
    await button('Settings').click()
    await button('Downloads').click()
    const started = page.waitForRequest('**' + held)
    await button('Download Signal').click()
    await started
    await button('Games').click()
    await createParty(page)
    for (const file of map) assert.ok(!requests.includes(fileURL(file.digest)))
    assert.equal(await page.locator('iframe').count(), 0)
    const fetchingMap = page.waitForResponse('**' + fileURL(map[0].digest))
    await button('Launch').click()
    await fetchingMap
    release.resolve()
    await page.frameLocator('iframe').locator('body[data-started=true]').waitFor()
    const expected = [...new Set([...core, ...map].map(file => fileURL(file.digest)))]
    assert.deepEqual(requests.sort(), expected.sort())
    assert.deepEqual(faults, [])
    console.log('PASS  Launch kept a live core request and fetched only the chosen map.')
  } finally {
    release.resolve()
    await page.close()
  }
}

// Start with an empty browser profile. Leave a core file outstanding while
// the captain switches maps. Restart the browser before actually playing.
async function partyRestart(type, options) {
  const descriptor = async id => (await fetch(service.base + 'play/signal/' + id + '/package.json')).json()
  const { core, map } = await descriptor('relay')
  const doubled = (await descriptor('double')).map
  const files = group => group.map(file => fileURL(file.digest)).sort()
  const held = fileURL(core[0].digest)
  const old = fileURL(map[0].digest)
  const profile = join(temp, 'party-profile')
  for (const first of [true, false]) {
    const session = await type.launchPersistentContext(profile, options)
    const release = Promise.withResolvers()
    const requests = []
    try {
      page = session.pages()[0] ?? await session.newPage()
      page.setDefaultTimeout(15_000)
      page.on('pageerror', e => faults.push(e.message))
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path.startsWith('/files/')) requests.push(path)
      })
      if (first) {
        for (const path of [held, old]) await page.route('**' + path, async route => {
          await release.promise
          await route.continue()
        })
      }
      await page.goto(service.base)
      await enterName(page, 'Piper')
      await createParty(page)
      const save = page.getByRole('button', { name: /^Download now/ })
      await page.getByRole('heading', { name: 'Relay', level: 2, exact: true }).waitFor()
      await save.waitFor()
      assert.deepEqual(requests, [], 'browsing a party never downloads a package')
      if (first) {
        const pending = Promise.all([held, old].map(path => page.waitForRequest('**' + path)))
        await save.click()
        await pending
      }
      await changeMap(1)
      await page.getByRole('heading', { name: 'Double', level: 2, exact: true }).waitFor()
      if (first) {
        release.resolve()
        await save.waitFor()
        for (const path of files(core)) assert.equal(requests.filter(p => p === path).length, 1, 'keep each core request')
        assert.ok(requests.every(path => files([...core, ...map]).includes(path)), 'new map waits for a new press')
        requests.length = 0
        await save.click()
        await page.locator('.ahead').waitFor({ state: 'detached' })
        assert.deepEqual(requests.sort(), files(doubled), 'only the newly chosen map should be missing')
        assert.equal(await page.locator('iframe').count(), 0, 'saving cannot run the game')
      } else {
        await button('Launch').click()
        await page.frameLocator('iframe').locator('body[data-started=true][data-map=double]').waitFor()
        assert.deepEqual(requests, [], 'core and selected map survived a full browser restart')
      }
      assert.deepEqual(faults, [])
    } finally {
      release.resolve()
      await session.close()
    }
  }
  console.log('PASS  A party changed maps mid-download, saved the new choice and launched after restart.')
}

// The server may have started while this client still sees "loading".
// Keep its notice on the wire until the game reports a failure.
async function delayedStart() {
  page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  const start = Promise.withResolvers()
  await page.routeWebSocket('**/ws?*', client => {
    const server = client.connectToServer()
    let held = false, first = true
    const queue = []
    server.onMessage(message => {
      if (first && typeof message === 'string' && JSON.parse(message).room?.phase === 'playing') {
        first = false
        held = true
        start.resolve(() => {
          held = false
          for (const packet of queue.splice(0)) client.send(packet)
        })
      }
      if (held) queue.push(message)
      else client.send(message)
    })
  })
  try {
    await page.goto(service.base)
    await enterName(page, 'Piper')
    await createParty(page)
    await button('Launch').click()
    const fixture = page.frameLocator('iframe')
    await fixture.locator('body[data-map]').waitFor({ state: 'attached' })
    const release = await Promise.race([start.promise, page.waitForTimeout(10_000)])
    assert.ok(release, 'Reached the start barrier')
    await fixture.locator('#interrupt').evaluate(button => button.click())
    await page.locator('iframe').waitFor({ state: 'detached' })
    release()
    await page.getByRole('alert').filter({ hasText: 'The game stopped on this device.' }).waitFor()
    await button('End match').click()
    await button('End for everyone?').click()
    await button('Launch').click()
    const playing = fixture.locator('body[data-started=true]')
    await playing.waitFor()
    // A resize can defer another notification to the next paint without a script throwing.
    await playing.evaluate(() => new Promise(resolve => {
      dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.' }))
      setTimeout(resolve, 50)
    }))
    await fixture.locator('#tap').click()
    await fixture.locator('body[data-score="1"]').waitFor()
    console.log('PASS  A late start shows the interruption. A resize notice leaves the next round playable.')
  } finally { await page.close() }
}

// Let the player adjust a preference twice while the game prepares its scene.
// An asynchronous initializer may not have installed its listener yet.
async function preferencesDuringLoad() {
  page = await browser.newPage()
  page.setDefaultTimeout(12_000)
  page.on('pageerror', e => faults.push(e.message))
  await page.addInitScript(() => {
    window.beforeSettings = session => new Promise(finish => { window.waiting = { session, finish } })
  })
  try {
    await page.goto(service.base)
    await enterName(page, 'Piper')
    await createParty(page)
    // Orbit waits for all its files before beginning preparation.
    await changeMap(2)
    await button('Launch').click()
    await page.frameLocator('iframe').locator('body[data-map]').waitFor({ state: 'attached' })
    const frame = page.frames().find(f => f.url().endsWith('/play/orbit/relay/'))
    await frame.waitForFunction(() => window.waiting?.session.localSettings.volume === 0.5)
    const bar = page.getByRole('progressbar', { name: 'Preparation' })
    assert.equal(await bar.getAttribute('value'), null, 'No measurement yet')
    await frame.evaluate(() => window.waiting.session.progress(0))
    await page.getByText('Preparing 0%', { exact: true }).waitFor()
    assert.equal(await bar.getAttribute('value'), '0')
    await button('Preferences').click()
    const volume = page.getByRole('spinbutton', { name: 'Volume' })
    for (const step of [0.6, 0.7]) {
      await volume.press('ArrowUp')
      await frame.waitForFunction(v => window.waiting.session.localSettings.volume === v, step)
    }
    for (const [raw, text] of [[false, 'This browser did not let the game turn off mouse acceleration.'], [true, 'Mouse acceleration is off in the game.']]) {
      await frame.evaluate(raw => window.waiting.session.input({ raw }), raw)
      await page.getByText(text, { exact: true }).waitFor()
    }
    await frame.evaluate(() => window.waiting.session.input({}))
    await page.evaluate(() => new Promise(done => setTimeout(done, 100)))
    await page.getByText('Mouse acceleration is off in the game.', { exact: true }).waitFor()
    await button('Close').click()
    await frame.evaluate(() => window.waiting.finish())
    const body = frame.locator('body[data-started=true]')
    await body.waitFor()
    assert.equal(JSON.parse(await body.getAttribute('data-local')).volume, 0.7)
    assert.equal(await body.getAttribute('data-updates'), '1', 'Apply only the latest missed change')
    await button('Preferences').click()
    await volume.press('ArrowDown')
    await frame.waitForFunction(() => document.body.dataset.updates === '2')
    assert.equal(JSON.parse(await body.getAttribute('data-local')).volume, 0.6)
    assert.deepEqual(faults, [])
    console.log('PASS  Preferences changed before the game subscribed and during the match')
  } finally { await page.close() }
}

// IndexedDB is asynchronous. Check the resolved boolean on every attempt.
async function waitForFile(digest, present) {
  const hasFile = () => page.evaluate(expected => new Promise((resolve, reject) => {
    const open = indexedDB.open('gamelobby-packages-v2')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('files').objectStore('files').getAllKeys()
      request.onsuccess = () => resolve(request.result.some(key => Array.isArray(key) && key[0] === expected))
      request.onerror = () => reject(request.error)
      db.close()
    }
  }), digest)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await hasFile() === present) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.equal(await hasFile(), present, 'Cached digest ' + digest)
}

// Keep the same browser and origin through a real host upgrade. A publisher
// can change the logic of one map without making players download another.
async function upgrade(signal, orbit) {
  const base = service.base
  const swap = async (label, games) => {
    await page.goto('about:blank')
    const dist = join(temp, label)
    await stage(dist, games)
    await service.close()
    visited.length = 0
    service = await host(dist, '127.0.0.1', path => visited.push(path), undefined, new URL(base).port)
    assert.equal(service.base, base)
  }
  const packages = async game => (await fetch(base + 'play/' + game + '/double/package.json')).json()
  const enter = async () => {
    await page.goto(service.base)
    await enterName(page, 'Piper')
    await createParty(page)
    await button('Launch').waitFor()
  }
  async function round(revised) {
    await button('Launch').click()
    const body = page.frameLocator('iframe').locator('body[data-started=true]')
    await body.waitFor()
    const map = await body.getAttribute('data-map')
    assert.equal(await body.getAttribute('data-edition'), revised ? 'two' : null)
    for (let i = 0; i < (map === 'relay' ? 3 : 2); i++) await body.locator('#tap').click()
    await button('Rematch').waitFor()
    return map
  }

  page = await browser.newPage()
  page.on('pageerror', e => faults.push(e.message))
  const original = await packages('signal')
  const old = original.map[0].digest
  assert.equal((await packages('orbit')).map[0].digest, old, 'the two games share this script')
  await enter()
  assert.equal(await round(false), 'relay')
  await changeMap(1)
  assert.equal(await round(false), 'double')
  await waitForFile(old, true)
  await swap('one-game', [orbit])
  await enter()
  assert.equal(await round(false), 'relay')
  const onlyOrbit = (await packages('orbit')).core[1].digest
  assert.deepEqual(visited.splice(0), [fileURL(onlyOrbit)], 'only the other game’s unique file should transfer')
  await changeMap(1)
  assert.equal(await round(false), 'double')
  assert.deepEqual(visited.splice(0), [], 'Orbit can save Double using the files already held for Signal')
  await waitForFile(original.core[1].digest, true)

  const finish = await beginGameBuild(signal.root)
  const dist = join(signal.root, 'dist')
  await appendFile(join(dist, 'maps/double.js'), '\n;document.body.dataset.edition = "two"')
  await finish(dist)
  await swap('updated', [{ ...signal, sdk: true }])
  const next = (await packages('signal')).map[0].digest
  assert.notEqual(next, old)
  await enter()
  if (!await page.getByRole('heading', { name: 'Double', level: 2, exact: true }).count()) await changeMap(1)
  assert.equal(await round(true), 'double')
  assert.deepEqual(visited.splice(0), [fileURL(next)], 'only the revised map script should transfer')
  await changeMap(0)
  assert.equal(await round(false), 'relay')
  assert.deepEqual(visited, [], 'an unselected map survives a release change')

  await waitForFile(next, true)
  await waitForFile(old, true)
  await waitForFile(onlyOrbit, true)

  // Only after the last game drops a shared script can the browser discard it.
  await appendFile(join(orbit.root, 'dist/maps/double.js'), '\n;document.body.dataset.edition = "two"')
  await swap('together', [{ ...signal, sdk: true }, orbit])
  await enter()
  await changeMap(3)
  assert.equal(await round(true), 'double')
  assert.deepEqual(visited, [], 'each game kept its own files and shared the revised script')
  await waitForFile(old, false)
  await page.close()
  assert.deepEqual(faults, [])
  console.log('PASS  Swapping libraries kept both games and replaced one script after its last use.')
}

async function localParty() {
  visited.length = 0
  const players = await openParty(browser, service.base, 1, 4)
  page = players[0]
  try {
    assert.equal(new Set(players.map(player => player.context())).size, 4)
    for (const player of players) {
      await player.getByRole('heading', { name: 'Double', level: 2, exact: true }).waitFor()
      await player.locator('.members .name', { hasText: 'Player 4' }).waitFor()
    }
    assert.deepEqual(visited, [], 'An automatic party waits for the host to launch')
    await button('Launch').click()
    const games = players.map(player => player.frameLocator('iframe').locator('body[data-map=double][data-started=true]'))
    await Promise.all(games.map(body => body.waitFor()))
    for (let i = 0; i < 2; i++) await games[3].locator('#tap').click()
    for (const player of players) {
      const row = scoreTable(player).getByRole('row').filter({ has: player.getByRole('rowheader', { name: 'Player 4', exact: true }) })
      assert.equal(await row.getByRole('cell').last().textContent(), '4')
    }
    console.log('PASS  Four local players joined on the requested map and saw the guest’s score.')
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
}

async function exercise(url, secure) {
  visited.length = 0
  page = await browser.newPage({ viewport: { width: 1320, height: 900 } })
  page.on('pageerror', e => faults.push(e.message))
  let verifyingFailure = false
  page.on('console', m => {
    if (m.type() !== 'error') return
    if (verifyingFailure && /integrity|digest|blob:|SRI/i.test(m.text())) return
    faults.push(m.text())
  })
  page.setDefaultTimeout(10_000)
  const launch = async map => (await fetch(service.base + 'play/signal/' + map + '/package.json')).json()
  const relay = await launch('relay')
  const doubled = await launch('double')
  const cores = await (await fetch(service.base + 'cores.json')).json()
  assert.deepEqual(cores.signal, relay.core)
  assert.deepEqual(cores.signal, doubled.core)
  const paths = files => files.map(f => fileURL(f.digest)).sort()
  await page.goto(url)
  assert.equal(await page.evaluate(() => isSecureContext), secure)
  await button('Settings').click()
  await button('Downloads').click()
  assert.deepEqual(visited.splice(0), [], 'Browsing cannot start a download')
  await button('Download Signal').click()
  const saved = page.getByRole('region', { name: 'Downloads' }).getByText('Downloaded', { exact: true })
  await saved.waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.deepEqual(visited.splice(0).sort(), paths(relay.core), 'Saving a core cannot prefetch any map')
  await page.goto(url)
  await button('Settings').click()
  await button('Downloads').click()
  await saved.waitFor()
  await button('Games').click()
  await enterName(page, 'Piper')
  await createParty(page)
  const invite = await page.getByLabel('Invite link').inputValue()
  assert.deepEqual(visited.splice(0), [], 'Browsing and choosing a map must not fetch game code')
  await play('signal', 'relay', 'Launch', true)
  assert.deepEqual(visited.sort(), paths(relay.map), 'After saving, only the chosen map should arrive')
  visited.length = 0
  await changeMap(1)
  await play('signal', 'double', 'Launch')
  assert.deepEqual(visited.sort(), paths(doubled.map), 'The core should stay warm')
  visited.length = 0
  await play('signal', 'double', 'Rematch')
  assert.deepEqual(visited, [], 'Both packages should stay warm on rematch')
  await changeMap(2)
  await play('orbit', 'relay', 'Launch')
  visited.length = 0
  assert.equal(await page.getByLabel('Invite link').inputValue(), invite)
  assert.deepEqual(faults, [])
  console.log('PASS  Isolated games, map change, cache, live preferences, binary input, scores and game change.', secure ? 'Secure' : 'HTTP')

  verifyingFailure = true
  await corrupt(relay.map[0])
  await play('orbit', 'relay', 'Rematch')
  assert.deepEqual(visited.splice(0), [fileURL(relay.map[0].digest)], 'Refresh only the damaged entry')

  // An altered script must end loading before any game code runs. Damage
  // both the stored copy and the repair response, preserving the byte count.
  await corrupt(relay.map[0])
  await page.route('**' + fileURL(relay.map[0].digest), async route => {
    await route.fulfill({ status: 200, body: 'x'.repeat(relay.map[0].bytes) })
  })
  await button('Rematch').click()
  await page.getByText(/could not load/).waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.equal(await page.getByLabel('Invite link').inputValue(), invite)
  console.log('PASS  Integrity failure returned the player to the same party.')
  await page.unrouteAll({ behavior: 'wait' })
  await button('Leave').click()
  await button('Leave the party?').click()
  await page.getByRole('heading', { name: 'Games', exact: true }).waitFor()
  // Before the ownership index, a saved file could belong to another library.
  const legacy = 'x'.repeat(64)
  await corrupt({ digest: legacy, bytes: 42 })
  await page.reload()
  assert.equal(await (await nameField(page)).inputValue(), 'Piper')
  await createParty(page, 'Signal')
  await play('signal', 'relay', 'Launch')
  assert.deepEqual(visited.splice(0), [fileURL(relay.map[0].digest)], 'Recover the bad file after reload')
  verifyingFailure = false
  await waitForFile(legacy, true)
  await changeMap(1)
  await play('signal', 'double', 'Launch')
  assert.deepEqual(visited, [], 'Pruning stale versions keeps every current map')
  await changeMap(0)
  // The host picked Relay, but the result still describes Double.
  await page.getByRole('radio', { name: 'Last round', exact: true }).check()
  await page.getByRole('columnheader', { name: 'Bonus' }).waitFor()
  await play('signal', 'relay', 'Launch')
  assert.deepEqual(visited, [], 'Current map is still cached')

  await button('History').click()
  const latest = page.getByRole('region', { name: 'Rounds' }).getByRole('listitem')
  await latest.nth(0).getByText('Taps 3', { exact: true }).waitFor()
  await latest.nth(1).getByText('Taps 2, Bonus 2', { exact: true }).waitFor()

  await button('Settings').click()

  await button('Downloads').click()
  await button('Clear game files').click()
  await button('Clear all?').click()
  await page.getByRole('region', { name: 'Downloads' }).getByText('None').waitFor()
  await waitForFile(legacy, false)
  await page.getByRole('button', { name: /^Party/ }).click()
  await play('signal', 'relay', 'Rematch')
  assert.deepEqual(visited.sort(), paths([...relay.core, ...relay.map]), 'Clearing releases all the files')
  assert.deepEqual(faults, [])
  console.log('PASS  Reuse across reloads, repair, pruning and clearing downloaded files.')
  const other = await browser.newPage()
  other.setDefaultTimeout(10_000)
  try {
    await other.goto(await page.getByLabel('Invite link').inputValue())
    await enterName(other, 'Sol')
    await other.getByRole('button', { name: 'Join party', exact: true }).click()
    await other.getByRole('heading', { name: /'s party$/ }).waitFor()
    await button('Rematch').click()
    await page.frameLocator('iframe').locator('body[data-started=true] #interrupt').click()
    await page.getByRole('alert').filter({ hasText: 'The game stopped on this device.' }).waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
    const tap = other.frameLocator('iframe').locator('body[data-started=true] #tap')
    for (let i = 0; i < 3; i++) await tap.click()
    await button('Rematch').waitFor()
    await page.getByRole('heading', { name: 'Sol wins' }).waitFor()
    assert.equal(await page.getByText(/stopped on this device/).count(), 0)
    await button('Rematch').click()
    await other.frameLocator('iframe').locator('body[data-started=true] #crash').click()
    await other.getByRole('alert').filter({ hasText: 'The game stopped on this device.' }).waitFor()
    assert.equal(await other.locator('iframe').count(), 0)
    const hostTap = page.frameLocator('iframe').locator('body[data-started=true] #tap')
    for (let i = 0; i < 3; i++) await hostTap.click()
    await other.getByRole('heading', { name: 'Piper wins' }).waitFor()
    assert.equal(await other.getByText(/stopped on this device/).count(), 0)
    assert.deepEqual(faults, [])
    console.log('PASS  Explicit and uncaught game failures stayed local. Both players saw the result.')
  } finally { await other.close() }
  await page.close()
}

try {
  const signal = await makeFixture(join(temp, 'signal'), 'signal', ['media'])
  const finish = await beginGameBuild(signal.root)
  await finish(join(signal.root, 'dist'))
  const orbit = await makeFixture(join(temp, 'orbit'), 'orbit')
  await stage(out, [{ ...signal, sdk: true }, orbit])
  service = await host(out, '127.0.0.1', path => visited.push(path))
  const type = { chromium, firefox, webkit }[engine]
  const options = engine === 'chromium' ? {
    channel: testChannel(),
    args: ['--host-resolver-rules=MAP local-fixture.test 127.0.0.1', '--no-proxy-server']
  } : {}
  await restart(temp, type, options)
  await partyRestart(type, options)
  browser = await type.launch(options)
  console.log(engine, browser.version())
  if (engine === 'webkit') pointerAvailable = await checkWebKitPointer(browser)
  await preparation(browser, service.base)
  await overlappingReleases(browser, service.base)
  await cacheInventory(browser, service.base)
  await overlap()
  await delayedStart()
  await preferencesDuringLoad()
  await exercise(service.base, true)
  if (engine === 'chromium') {
    await authorChecks(browser, temp)
    const plain = service.base.replace('127.0.0.1', 'local-fixture.test')
    await exercise(plain, false)
    await overlappingReleases(browser, plain)
  }
  await upgrade(signal, orbit)
  await localParty()
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(0, 1000))
  console.error(faults)
  throw error
} finally {
  await browser?.close()
  await service?.close()
  if (dirname(await realpath(temp)) === scratch) await rm(temp, { recursive: true, force: true })
}
