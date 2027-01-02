import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { inputLimit, loadingLimitMs, matchHeader, readPacket, snapshotLimit } from '../../shared/protocol.ts'
import { enterName } from '../app/steps.ts'

export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const label = (page, name) => page.getByLabel(name, { exact: true })
export const changeMap = page => page.getByRole('button', { name: /^Change (game or )?map$/ })
export const scoreTable = page => page.getByRole('table', { name: 'Scores', exact: true })

/** Inspect the real messages leaving this browser, without adding test hooks to a game. */
export async function visit(browser, url, name, { driver, lag, captures, viewport, mbps }) {
  if (driver) assert.ok(driver.unpackInput && driver.Button && driver.createMotionProbe,
    'Rebuild Arena and the lobby to include the input and movement checks')
  const page = await browser.newPage({ viewport })
  const errors = []
  const files = []
  let packageBytes = 0
  let checkLimit
  const matches = []
  let state
  let probe
  const report = text => {
    errors.push(text.slice(0, 400))
    if (errors.length <= 6) console.error(name, errors.at(-1))
  }
  page.setDefaultTimeout(25_000)
  page.on('pageerror', e => report(e.message))
  page.on('console', m => { if (m.type() === 'error') report(m.text()) })
  page.on('response', r => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/files/')) {
      files.push(path)
      const bytes = Number(r.headers()['content-length'])
      if (!Number.isSafeInteger(bytes) || bytes < 0) report('Missing file length')
      else packageBytes += bytes
    }
    if (r.status() >= 400) report(path + ' HTTP ' + r.status())
  })
  function received(payload) {
    if (typeof payload === 'string') {
      const msg = JSON.parse(payload)
      if (msg.type !== 'state') return
      state = msg.room
      if (!state.match) probe = undefined
      if (state.match && matches.at(-1)?.id !== state.match.id) {
        // A friend sitting out sees the round in the lobby but has no player to track.
        probe = state.match.players.some(player => player.id === msg.selfId)
          ? driver?.createMotionProbe(state.match, msg.selfId) : undefined
        matches.push({ id: state.match.id, header: matchHeader(state.match.id),
          loading: performance.now(), inputs: 0, snapshots: 0, buttons: 0, moved: false })
      }
    } else if (matches.length) {
      const m = matches.at(-1)
      const bytes = readPacket(m.header, payload, snapshotLimit)
      if (!bytes) return report('Unexpected snapshot header or size')
      m.snapshots++
      const next = probe?.(bytes)
      if (!next) return
      m.latest = next
      if (m.origin && !m.displaced && next.live && next.alive && next.tick > m.origin.tick && next.ack >= m.seq &&
          Math.hypot(next.x - m.origin.x, next.z - m.origin.z) >= 0.02) {
        m.displaced = performance.now()
      }
    }
  }
  function sent(payload) {
    if (!matches.length) return
    if (typeof payload === 'string') {
      const event = JSON.parse(payload)
      const round = matches.at(-1)
      if (event.type === 'progress' && event.percent === 100) round.fetched = performance.now()
      if (event.type === 'ready') round.ready = performance.now()
      return
    }
    const bytes = readPacket(matches.at(-1).header, payload, inputLimit)
    if (!bytes) return report('Unexpected input header or size')
    const m = matches.at(-1)
    m.inputs++
    if (!driver) return // Test games exercise the transport without Arena's controls.
    const input = driver.unpackInput(bytes)
    if (!input) return report('Undecodable Arena input')
    for (const cmd of input.commands) {
      m.buttons |= cmd.buttons
      if (!m.moved && (cmd.forward || cmd.right)) {
        m.moved = true
        m.firstMovement = performance.now()
        m.seq = cmd.seq
        m.origin = m.latest
      }
    }
  }
  if (lag) {
    // Add latency on only this connection. The real host still handles all game traffic.
    await page.routeWebSocket('**/ws?*', client => {
      const upstream = client.connectToServer()
      let open = true
      const forward = (to, msg, inspect) => setTimeout(() => {
        if (!open) return
        inspect?.(msg)
        to.send(msg)
      }, lag)
      client.onMessage(msg => { sent(msg); forward(upstream, msg) })
      upstream.onMessage(msg => forward(client, msg, received))
      client.onClose(() => { open = false; void upstream.close() })
      upstream.onClose(() => { open = false; void client.close() })
    })
  } else {
    page.on('websocket', socket => {
      socket.on('framereceived', ({ payload }) => received(payload))
      socket.on('framesent', ({ payload }) => sent(payload))
    })
  }
  if (mbps !== undefined) {
    // Limit this guest's HTTP responses as a group. The optional socket
    // delay above still applies separately to game messages in both directions.
    const origin = new URL(url).origin
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    const { ruleIds } = await cdp.send('Network.emulateNetworkConditionsByRule', {
      offline: false,
      matchedNetworkConditions: [{
        urlPattern: origin + '/*', latency: (lag ?? 0) * 2,
        downloadThroughput: mbps * 125_000, uploadThroughput: -1
      }]
    })
    assert.equal(ruleIds.length, 1)
    const packages = new Set()
    const limited = new Set()
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url.startsWith(origin + '/files/')) packages.add(requestId)
    })
    cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId, appliedNetworkConditionsId }) => {
      if (appliedNetworkConditionsId === ruleIds[0]) limited.add(requestId)
    })
    console.log(name, 'download limit', mbps, 'Mbps, minimum HTTP latency', 2 * (lag ?? 0), 'ms')
    checkLimit = () => {
      assert.equal(packages.size, files.length, 'All game downloads reached the network')
      for (const request of packages) assert.ok(limited.has(request), 'Guest download limit was applied')
      packages.clear()
      limited.clear()
    }
  }
  await page.goto(url)
  await enterName(page, name)

  async function picture(step) {
    if (!captures) return
    await mkdir(captures, { recursive: true })
    await page.screenshot({ path: join(captures, name + '-' + step + '.png') })
  }
  async function entered(map, shaped = false) {
    // At 10 Mbps, three uncached guests can take over two minutes while
    // making steady progress. Allow the host to report its own deadline.
    const timeout = shaped ? loadingLimitMs + 5000 : 125_000
    await Promise.race([
      page.locator('.matchbar .tally').first().waitFor({ timeout }),
      page.getByText(/could not load|unexpectedly|too long to load|stopped on this device/).waitFor({ timeout })
        .then(() => { throw Error(name + ' could not enter ' + map) })
    ])
    const frame = page.frames().find(f => f.url().endsWith('/play/arena/' + map + '/'))
    assert.ok(frame, name + ' entered ' + map)
    assert.equal(state?.phase, 'playing')
    const canvas = frame.locator('#world')
    await canvas.waitFor()
    const info = await canvas.evaluate(el => {
      let parentAccess
      try { parentAccess = parent.document.title } catch (e) { parentAccess = e.name }
      return { origin: self.origin, parentAccess, secure: isSecureContext,
        backend: el.getContext('webgpu') ? 'webgpu' : el.getContext('webgl2') ? 'webgl2' : 'unknown',
        size: [el.width, el.height] }
    })
    assert.equal(info.origin, 'null')
    assert.equal(info.parentAccess, 'SecurityError')
    assert.notEqual(info.backend, 'unknown')
    assert.ok(info.size.every(n => n > 100))
    return { frame, canvas, info }
  }
  function takeDownloads() {
    checkLimit?.()
    const result = { bytes: packageBytes, paths: files.splice(0) }
    packageBytes = 0
    return result
  }
  return { page, name, entered, picture, files, matches, errors, room: () => state, driver, takeDownloads }
}

async function takeControl(page, { frame, canvas }) {
  await page.bringToFront()
  await canvas.click()
  const webkit = page.context().browser().browserType().name() === 'webkit'
  const locked = await frame.waitForFunction(() => document.pointerLockElement === document.querySelector('#world'),
    null, { timeout: 3500 }).then(() => true, () => false)
  if (!locked) {
    assert.ok(webkit, 'Mouse capture failed')
    await frame.getByText(/Enter to play with a free mouse/).waitFor()
    await page.keyboard.press('Enter')
    await frame.waitForFunction(() => document.querySelector('#world').style.cursor === 'none')
  } else await page.locator('#app[hidden]').waitFor({ state: 'attached' })
  return locked
}

async function release(page, frame, locked) {
  if (locked) await frame.evaluate(() => document.exitPointerLock())
  else {
    await page.keyboard.press('Escape')
    await frame.waitForFunction(() => document.querySelector('#world').style.cursor !== 'none')
  }
  await button(page, 'Preferences').waitFor()
}

export async function waitForGo(frame) {
  // The client can transmit input during the countdown. Wait for the game's
  // own Go signal. It stays in the HUD after the banner fades on a slow seat.
  // A locator wait backs off by up to half a second during the countdown.
  await frame.waitForFunction(() => document.querySelector('.count > span')?.textContent === 'Go')
  return performance.now()
}

/** Verify the rest of the party one seat at a time. Only one page owns the mouse. */
export async function checkMovement(seat, round, go) {
  const { page, matches } = seat
  const { frame } = round
  const locked = await takeControl(page, round)
  const m = matches.at(-1)
  m.go = go
  assert.ok(m.latest?.live && m.latest.alive, seat.name + ' can move')
  await page.keyboard.down('KeyW')
  const limit = performance.now() + 3000
  while (!m.displaced && performance.now() < limit) await delay(10)
  await page.keyboard.up('KeyW')
  assert.ok(m.firstMovement >= go && m.displaced >= m.firstMovement,
    seat.name + ' sent movement after Go and the host confirmed it')
  await release(page, frame, locked)
}

/** Real keyboard, pointer lock and mouse events on the invited player's page. */
export async function exercise(seat, round, startSignal) {
  const { page, picture, matches } = seat
  const { frame } = round
  const locked = await takeControl(page, round)
  await page.keyboard.down('Tab')
  await frame.getByRole('cell', { name: seat.name, exact: true }).waitFor()
  await picture('standings')
  await page.keyboard.up('Tab')
  const m = matches.at(-1)
  m.go = await (startSignal ?? waitForGo(frame))
  // The client's picture can lead the confirmed clock by a few ticks.
  while (!m.latest?.live && performance.now() - m.go < 3000) await delay(10)
  assert.ok(m.latest?.live && m.latest.alive, 'Live player in a host snapshot')
  await page.keyboard.down('KeyW')
  await page.keyboard.down('Space')
  await page.mouse.down()
  await delay(500)
  await page.keyboard.up('Space')
  await page.keyboard.down('ShiftLeft')
  await page.mouse.move(520, 284, { steps: 5 })
  await delay(300)
  await page.keyboard.up('ShiftLeft')
  await page.mouse.up()
  await page.keyboard.press('KeyE', { delay: 150 })
  await page.keyboard.press('KeyG', { delay: 150 })
  await page.keyboard.up('KeyW')
  await delay(750)
  await picture('playing')
  assert.ok(m.inputs > 20 && m.snapshots > 20, 'Two-way binary traffic')
  assert.ok(m.moved, 'Movement reached the wire')
  assert.ok(m.firstMovement >= m.go, 'First movement command follows the start signal')
  assert.ok(m.displaced >= m.firstMovement, 'The host acknowledged movement and changed the player position')
  for (const action of ['jump', 'slide', 'fire', 'ram', 'charge']) {
    assert.ok((m.buttons & seat.driver.Button[action]) !== 0, action + ' reached the wire')
  }
  await release(page, frame, locked)
  console.log('PASS', locked ? 'Pointer lock' : 'Free mouse', 'movement, jump, slide, fire, ram, charge, scores and release')
}

/** Change an unused action from the lobby in the middle of a real match. */
export async function rebind(guest, round, host, game) {
  const { page } = guest
  const match = guest.matches.at(-1)
  const alt = guest.driver.Button.alt
  const action = game.localSettings.find(s => s.id === 'alt' && s.kind === 'key')
  assert.equal(action?.default, 'Mouse2', 'Exercise the alternate fire binding with a right click')
  // A lobby that knows the action names it first, as in "Alternate fire (Second fire)". It can also stand behind the first few.
  const label = action.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const binding = p => p.getByRole('button', { name: new RegExp(`^(${label}|.+ \\(${label}\\)):`) })
  async function openControls(p) {
    await button(p, 'Preferences').click()
    await p.getByRole('complementary', { name: 'Preferences' }).waitFor()
    const all = p.getByRole('button', { name: /^Show all \d+ controls$/ })
    if (!await binding(p).count() && await all.count()) await all.click()
  }
  await openControls(page)
  const original = await binding(page).innerText()
  await binding(page).click()
  await page.keyboard.press('KeyJ')
  assert.notEqual(await binding(page).innerText(), original)
  await button(page, 'Close').click()
  const locked = await takeControl(page, round)
  await page.mouse.click(545, 310, { button: 'right', delay: 150 })
  await delay(350)
  assert.equal(match.buttons & alt, 0, 'Neither rebinding nor pressing the old button should fire')
  await page.keyboard.press('KeyJ', { delay: 150 })
  await delay(350)
  assert.equal(match.buttons & alt, alt, 'The replacement key works in this round')
  await release(page, round.frame, locked)
  await host.page.bringToFront()
  await openControls(host.page)
  assert.equal(await binding(host.page).innerText(), original)
  await button(host.page, 'Close').click()
  console.log('PASS  A guest changed a control mid-match without changing the host’s binding')
}
