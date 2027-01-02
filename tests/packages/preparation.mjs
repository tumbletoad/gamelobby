import assert from 'node:assert/strict'
import { loadingIdleMs, loadingLimitMs } from '../../shared/protocol.ts'
import { fileURL } from '../../shared/package.ts'
import { createParty, enterName } from '../app/steps.ts'

// Fire just the chosen loading deadline. A jump on the browser's clock would
// also expire the connection and could return the party for the wrong reason.
function trackDeadlines(delays) {
  if (self !== top) return
  const set = window.setTimeout.bind(window)
  const clear = window.clearTimeout.bind(window)
  const pending = new Map()
  // The held request also has a two-minute header deadline. Once the other
  // files have arrived, only the frame has restarted its idle callback.
  const seen = new WeakSet()
  window.setTimeout = (fn, delay, ...args) => {
    const id = set(fn, delay, ...args)
    if (delays.includes(delay)) {
      pending.set(id, { fn, delay, restarted: seen.has(fn) })
      seen.add(fn)
    }
    return id
  }
  window.clearTimeout = id => { pending.delete(id); clear(id) }
  window.framePending = () => [...pending.values()].some(item => item.restarted)
  window.deadlines = () => [...pending.values()].map(item => item.delay).sort((a, b) => a - b)
  window.timer = ms => [...pending].find(([, event]) => event.delay === ms)?.[0]
  window.expireLoad = ms => {
    const matches = [...pending.values()].filter(item => item.delay === ms && item.restarted)
    if (matches.length !== 1) throw Error('Expected one frame deadline')
    matches[0].fn()
  }
}

// The frame must stop immediately. Returning to the party can start new
// requests for the inventory. Give those headers time to arrive as well.
async function checkStopped(guest) {
  assert.equal(await guest.evaluate(() => window.framePending()), false)
  await guest.waitForFunction(() => window.deadlines().length === 0)
}

// The scene can start making progress while a lower priority asset is on its way.
function holdScene() {
  if (self === top) return
  window.beforeAssets = session => {
    session.progress(0.13)
    session.progress(0.29)
  }
  window.beforeSettings = session => new Promise(finish => {
    window.finishScene = finish
    window.prepare = values => values.forEach(value => session.progress(value))
  })
}

async function finishScene(host, guest, doc, reports) {
  const local = guest.getByRole('progressbar', { name: 'Preparation' })
  const timer = ms => guest.evaluate(delay => window.timer(delay), ms)
  await host.getByText('Preparing 29%', { exact: true }).waitFor()
  await guest.frameLocator('iframe').locator('body[data-denied=true]').waitFor()
  const before = await Promise.all([timer(loadingIdleMs), timer(loadingLimitMs)])
  assert.deepEqual(await guest.evaluate(() => window.deadlines()), [loadingIdleMs, loadingLimitMs])
  assert.equal(await local.getAttribute('value'), '29')
  assert.equal(await guest.locator('.step').innerText(), 'Preparing the map, 29%')
  assert.deepEqual(reports.map(r => r.percent), [29])
  await doc.evaluate(() => window.prepare([0, 0.291, 0.29, 0.14, 2, NaN]))
  assert.deepEqual(await Promise.all([timer(loadingIdleMs), timer(loadingLimitMs)]), before)
  await doc.evaluate(() => window.prepare([0.3, 0.41, 0.8, 0.99999, 1]))
  await host.getByText('Almost ready', { exact: true }).waitFor()
  assert.equal(await local.getAttribute('value'), '100')
  assert.equal(await guest.locator('.step').innerText(), 'Almost ready')
  assert.notEqual(await timer(loadingIdleMs), before[0])
  assert.equal(await timer(loadingLimitMs), before[1])
  assert.equal(reports.at(-1)?.percent, 100)
  assert.equal(await doc.getAttribute('data-started'), null)
  await doc.evaluate(() => window.finishScene())
}

// Hold a real response at one seat. The fixture deliberately claims readiness
// before its last file arrives, so a ready check in the game would not suffice.
export async function preparation(browser, base) {
  const descriptor = async id => (await fetch(base + 'play/' + id + '/relay/package.json')).json()
  const { core, map } = await descriptor('signal')
  const normal = await descriptor('orbit')
  const file = core.find(f => f.path === 'media/fixture.bin')
  assert.equal(file.later, true)
  assert.ok([core[0], ...map, ...normal.core, ...normal.map].every(f => !f.later))
  const host = await browser.newPage()
  const guest = await browser.newPage()
  const errors = []
  const ready = [], failures = [], reports = [], downloads = []
  const deadlines = [loadingIdleMs, loadingLimitMs]
  await guest.addInitScript(trackDeadlines, deadlines)
  await guest.addInitScript(holdScene)
  const launch = () => host.getByRole('button', { name: 'Launch', exact: true })
  const held = '**' + fileURL(file.digest)
  const frame = page => page.frameLocator('iframe')
  const started = page => frame(page).locator('body[data-started=true]')
  for (const seat of [host, guest]) {
    seat.setDefaultTimeout(12_000)
    seat.on('pageerror', e => errors.push(e.message))
  }
  guest.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (typeof payload === 'string') {
      const command = JSON.parse(payload)
      if (command.type === 'progress') downloads.push(command)
      if (command.type === 'preparing') reports.push(command)
      if (command.type === 'ready') ready.push(command.matchId)
      if (command.type === 'failed') failures.push(command)
    }
  }))
  try {
    await host.goto(base)
    await enterName(host, 'Piper')
    await createParty(host)
    const invite = await host.getByLabel('Invite link').inputValue()
    await guest.goto(invite)
    await enterName(guest, 'Sol')
    await guest.getByRole('button', { name: 'Join party', exact: true }).click()
    await guest.getByRole('heading', { name: /'s party$/ }).waitFor()
    for (const outcome of ['cancel', 'corrupt', loadingIdleMs, 'finish']) {
      failures.length = 0
      downloads.length = 0
      const gate = Promise.withResolvers()
      await guest.route(held, async route => {
        await gate.promise
        if (outcome === 'corrupt') await route.fulfill({ status: 200, body: 'x'.repeat(file.bytes) })
        else await route.continue()
      })
      try {
        const requested = guest.waitForRequest(held)
        await launch().click()
        await requested
        const doc = frame(guest).locator('body[data-map=relay]')
        await doc.waitFor({ state: 'attached' })
        assert.equal(await doc.getAttribute('data-core'), null)
        if (outcome !== 'finish') await doc.locator('#early').evaluate(b => b.click())
        await host.getByText('Ready. Waiting for the others.', { exact: true }).waitFor()
        assert.equal(await started(host).count(), 0)
        assert.deepEqual(reports, [])
        await guest.getByRole('progressbar', { name: 'Download' }).waitFor()
        if (outcome === 'finish') {
          // A preference changed while the scene is waiting for its last asset
          // must reach a game that registers its listener after that await.
          await guest.getByRole('button', { name: 'Preferences' }).click()
          await guest.getByRole('spinbutton', { name: 'Volume' }).press('ArrowUp')
          await guest.getByRole('button', { name: 'Close', exact: true }).click()
        }
        // Time downloading the last asset must not count against game startup.
        assert.deepEqual(await guest.evaluate(() => window.deadlines()), [loadingIdleMs, loadingIdleMs])
        if (outcome === loadingIdleMs) {
          await guest.evaluate(ms => window.expireLoad(ms), outcome)
          await guest.getByRole('alert').filter({ hasText: /took too long/ }).waitFor()
          await host.getByText(/could not load/).waitFor()
        } else if (outcome === 'cancel') {
          // All distinct files except the held response have arrived. Even
          // an early ready() cannot turn those bytes into verified completion.
          const sizes = new Map([...core, ...map].map(f => [f.digest, f.bytes]))
          const total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
          const received = total - file.bytes
          const percent = Math.floor(received * 100 / total)
          await host.getByText(`Loading ${percent}%`, { exact: true }).waitFor()
          assert.equal(downloads.at(-1)?.received, received)
          await host.getByRole('button', { name: 'End match' }).click()
          await host.getByRole('button', { name: 'End for everyone?' }).click()
        } else gate.resolve()
        if (outcome === 'finish') {
          await finishScene(host, guest, doc, reports)
          await Promise.all([started(guest).waitFor(), started(host).waitFor()])
          assert.equal(await doc.getAttribute('data-core'), 'signal core')
          assert.equal(await doc.getAttribute('data-side'), 'relay data')
          assert.equal(await doc.getAttribute('data-denied'), 'true')
          assert.equal(JSON.parse(await doc.getAttribute('data-local')).volume, 0.6)
          assert.equal(await doc.getAttribute('data-updates'), '1')
          assert.equal(ready.length, 1)
          for (const command of reports) assert.deepEqual(command, {
            type: 'preparing', matchId: ready[0], percent: command.percent
          })
        } else {
          if (outcome === 'corrupt') await host.getByText(/could not load/).waitFor()
          await Promise.all([host, guest].map(p => p.locator('iframe').waitFor({ state: 'detached' })))
          await launch().waitFor()
          assert.equal(await host.getByLabel('Invite link').inputValue(), invite)
          assert.deepEqual(ready, [])
          assert.deepEqual(reports, [])
        }
        await checkStopped(guest)
        assert.deepEqual(downloads.filter(d => d.percent === 100), outcome === 'finish' ?
          [{ type: 'progress', matchId: ready[0], percent: 100 }] : [])
        assert.equal(failures.length, outcome === 'finish' || outcome === 'cancel' ? 0 : 1)
        // Never put local diagnostics or filenames on the room connection.
        for (const command of failures) assert.deepEqual(Object.keys(command).sort(), ['matchId', 'type'])
      } finally {
        gate.resolve()
        await guest.unrouteAll({ behavior: 'wait' })
      }
    }
    // Both profiles have the verified files now. Hold the scene on a warm
    // rematch to exercise the startup deadline independently of the network.
    for (let i = 0; i < 3; i++) await started(guest).locator('#tap').click()
    await host.getByRole('heading', { name: 'Sol wins' }).waitFor()
    await guest.getByRole('heading', { name: 'You win' }).waitFor()
    await host.getByRole('button', { name: 'Rematch', exact: true }).click()
    await host.getByText('Preparing 29%', { exact: true }).waitFor()
    assert.deepEqual(await guest.evaluate(() => window.deadlines()), deadlines)
    await guest.evaluate(ms => window.expireLoad(ms), loadingLimitMs)
    await guest.getByRole('alert').filter({ hasText: /took too long/ }).waitFor()
    await host.getByText(/could not load/).waitFor()
    await launch().waitFor()
    assert.equal(await host.getByLabel('Invite link').inputValue(), invite)
    await checkStopped(guest)
    assert.equal(ready.length, 1)
    assert.equal(failures.length, 1)
    assert.deepEqual(errors, [])
    console.log('PASS  The party saw measured preparation after file verification. Cancellation, corrupt bytes and both deadlines stayed distinct.')
  } finally { await Promise.all([host.close(), guest.close()]) }
}
