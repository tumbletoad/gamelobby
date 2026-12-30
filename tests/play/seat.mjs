import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { inputLimit, matchHeader, readPacket, snapshotLimit } from '../../shared/protocol.ts'

export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const label = (page, name) => page.getByLabel(name, { exact: true })

/** Inspect the real messages leaving this browser, without adding test hooks to a game. */
export async function visit(browser, url, name, { driver, lag, captures, viewport }) {
  const page = await browser.newPage({ viewport })
  const errors = []
  const files = []
  const matches = []
  let state
  const report = text => {
    errors.push(text.slice(0, 400))
    if (errors.length <= 6) console.error(name, errors.at(-1))
  }
  page.setDefaultTimeout(25_000)
  page.on('pageerror', e => report(e.message))
  page.on('console', m => { if (m.type() === 'error') report(m.text()) })
  page.on('response', r => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/files/')) files.push(path)
    if (r.status() >= 400) report(path + ' HTTP ' + r.status())
  })
  function received(payload) {
    if (typeof payload === 'string') {
      const msg = JSON.parse(payload)
      if (msg.type !== 'state') return
      state = msg.room
      if (state.match && matches.at(-1)?.id !== state.match.id) {
        matches.push({ id: state.match.id, header: matchHeader(state.match.id),
          loading: performance.now(), inputs: 0, snapshots: 0, buttons: 0, moved: false })
      }
    } else if (matches.length) {
      if (!readPacket(matches.at(-1).header, payload, snapshotLimit)) return report('Unexpected snapshot header or size')
      matches.at(-1).snapshots++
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
      }
    }
  }
  if (lag) {
    // Add latency on only this connection. The real host still handles all game traffic.
    await page.routeWebSocket('**/ws?*', client => {
      const upstream = client.connectToServer()
      let open = true
      const forward = (to, msg) => setTimeout(() => { if (open) to.send(msg) }, lag)
      client.onMessage(msg => { sent(msg); forward(upstream, msg) })
      upstream.onMessage(msg => { received(msg); forward(client, msg) })
      client.onClose(() => { open = false; void upstream.close() })
      upstream.onClose(() => { open = false; void client.close() })
    })
  } else {
    page.on('websocket', socket => {
      socket.on('framereceived', ({ payload }) => received(payload))
      socket.on('framesent', ({ payload }) => sent(payload))
    })
  }
  await page.goto(url)
  await label(page, 'Your name').fill(name)

  async function picture(step) {
    if (!captures) return
    await mkdir(captures, { recursive: true })
    await page.screenshot({ path: join(captures, name + '-' + step + '.png') })
  }
  async function entered(map) {
    await Promise.race([
      page.locator('.matchbar .tally').first().waitFor({ timeout: 125_000 }),
      page.getByText(/could not load|unexpectedly|too long to load|stopped on this device/).waitFor({ timeout: 125_000 })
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
  return { page, name, entered, picture, files, matches, errors, room: () => state, driver }
}

/** Real keyboard, pointer lock and mouse events on the invited player's page. */
export async function exercise(seat, round) {
  const { page, picture, matches } = seat
  const { frame, canvas } = round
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
  await page.keyboard.down('Tab')
  await frame.getByRole('cell', { name: seat.name, exact: true }).waitFor()
  await picture('standings')
  await page.keyboard.up('Tab')
  // Let the game count down before sampling commands on the live clock.
  await delay(3500)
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
  const m = matches.at(-1)
  assert.ok(m.inputs > 20 && m.snapshots > 20, 'Two-way binary traffic')
  assert.ok(m.moved, 'Movement reached the wire')
  for (const action of ['jump', 'slide', 'fire', 'ram', 'charge']) {
    assert.ok((m.buttons & seat.driver.Button[action]) !== 0, action + ' reached the wire')
  }
  if (locked) await frame.evaluate(() => document.exitPointerLock())
  else {
    await page.keyboard.press('Escape')
    await frame.waitForFunction(() => document.querySelector('#world').style.cursor !== 'none')
  }
  await button(page, 'Preferences').waitFor()
  console.log('PASS', locked ? 'Pointer lock' : 'Free mouse', 'movement, jump, slide, fire, ram, charge, scores and release')
}
