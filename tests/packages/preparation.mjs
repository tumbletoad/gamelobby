import assert from 'node:assert/strict'
import { fileURL } from '../../shared/package.ts'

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
  const ready = []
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
      if (command.type === 'ready') ready.push(command.matchId)
    }
  }))
  try {
    await host.goto(base)
    await host.getByLabel('Your name').fill('Piper')
    await host.getByRole('button', { name: 'Create party' }).first().click()
    const invite = await host.getByLabel('Invite link').inputValue()
    await guest.goto(invite)
    await guest.getByLabel('Your name').fill('Sol')
    await guest.getByRole('button', { name: 'Join party', exact: true }).click()
    await guest.getByRole('heading', { name: /'s party$/ }).waitFor()
    for (const outcome of ['cancel', 'corrupt', 'finish']) {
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
        if (outcome === 'finish') {
          // A preference changed while the scene is waiting for its last asset
          // must reach a game that registers its listener after that await.
          await guest.getByRole('button', { name: 'Preferences' }).click()
          await guest.getByRole('spinbutton', { name: 'Volume' }).press('ArrowUp')
          await guest.getByRole('button', { name: 'Close', exact: true }).click()
        }
        if (outcome === 'cancel') {
          await host.getByRole('button', { name: 'End match' }).click()
          await host.getByRole('button', { name: 'End for everyone?' }).click()
        } else gate.resolve()
        if (outcome === 'finish') {
          await Promise.all([started(guest).waitFor(), started(host).waitFor()])
          assert.equal(await doc.getAttribute('data-core'), 'signal core')
          assert.equal(await doc.getAttribute('data-side'), 'relay data')
          assert.equal(await doc.getAttribute('data-denied'), 'true')
          assert.equal(JSON.parse(await doc.getAttribute('data-local')).volume, 0.6)
          assert.equal(await doc.getAttribute('data-updates'), '1')
          assert.equal(ready.length, 1)
        } else {
          if (outcome === 'corrupt') await guest.getByText(/could not load/).waitFor()
          await Promise.all([host, guest].map(p => p.locator('iframe').waitFor({ state: 'detached' })))
          await launch().waitFor()
          assert.equal(await host.getByLabel('Invite link').inputValue(), invite)
          assert.deepEqual(ready, [])
        }
      } finally {
        gate.resolve()
        await guest.unrouteAll({ behavior: 'wait' })
      }
    }
    assert.deepEqual(errors, [])
    console.log('PASS  Preparation overlapped a slow file, respected cancellation and failed closed on corrupt bytes.')
  } finally { await Promise.all([host.close(), guest.close()]) }
}
