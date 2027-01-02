import assert from 'node:assert/strict'
import { leaseMs, linkMs } from '../../relay/wire.ts'
import { fileURL } from '../../shared/package.ts'
import { matchBudgetMs, shortMatchRules } from './arena.mjs'
import { button, changeMap, exercise, scoreTable } from './seat.mjs'
import { enterName } from '../app/steps.ts'

const minute = 60_000

/** Start after the first real round. Observe the actual deadlines on the desktop and operator. */
export async function playThroughExpiry({ host, browser, guest, room, internet, copyLink, until, before, game }) {
  const started = before.until - leaseMs
  const log = (...args) => console.log(new Date().toISOString(), ...args)
  assert.equal(leaseMs, 120 * minute)
  assert.equal(linkMs, 10 * minute)
  const party = room().code
  const players = room().players.map(p => p.id)
  const renew = button(host, 'Renew for two hours').first()
  const check = async expected => {
    const current = await internet(host)
    assert.equal(current.state, 'on')
    assert.deepEqual(current.guests, before.guests)
    assert.equal(current.until, expected)
    assert.deepEqual(guest.errors, [])
    for (const state of [room(), guest.room()]) {
      assert.equal(state.code, party)
      assert.deepEqual(state.players.map(p => p.id), players)
      assert.deepEqual(state.disconnected, [])
    }
    return current
  }
  async function waitTo(time, expected) {
    // Recheck the party every minute. Closing the desktop interrupts a wait.
    for (let left = time - Date.now(); left > 0; left = time - Date.now()) {
      await host.waitForTimeout(Math.min(left, minute))
      await check(expected)
    }
  }

  await check(before.until)
  log('Original sharing deadline', new Date(before.until).toISOString())
  assert.equal(await renew.count(), 0)
  await waitTo(started + 55 * minute, before.until)
  const unused = await copyLink()
  const { links } = await check(before.until)
  assert.equal(links.length, 1)
  assert.ok(links[0] - Date.now() > linkMs - 10_000)
  assert.equal(await renew.count(), 0)
  await waitTo(started + 61 * minute, before.until)
  await renew.click()
  await until('renewal', async () => (await internet(host)).until > before.until)
  const extended = (await internet(host)).until
  log('Renewed sharing deadline', new Date(extended).toISOString())
  assert.ok(extended >= before.until + 60 * minute)
  assert.deepEqual((await check(extended)).links, links)
  await renew.waitFor({ state: 'hidden' })
  log('PASS  Renewal kept the same guest and the original invitation deadline.')

  await waitTo(links[0] - 5000, extended)
  assert.ok(Date.now() < links[0])
  assert.deepEqual((await check(extended)).links, links)
  await waitTo(links[0] + 5000, extended)
  assert.equal((await internet(host)).links.length, 0)
  const late = await browser.newPage()
  await late.goto(unused)
  await enterName(late, 'Alex')
  const response = late.waitForResponse(r => new URL(r.url()).pathname === '/admit')
  const [reply] = await Promise.all([response, button(late, 'Join party').click()])
  assert.equal(reply.status(), 410)
  await late.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
  assert.equal((await late.context().cookies()).length, 0)
  await late.close()
  await check(extended)
  log('PASS  The unused link expired on time. The seated guest stayed online.')

  await waitTo(before.until + 12_000, extended)
  const map = game.maps.find(m => m.id === 'sluice')
  const loaded = new Set(guest.files.splice(0))
  await changeMap(host).click()
  await host.getByRole('dialog').locator('.choice', { hasText: map.name }).click()
  await button(host, 'Use this map').click()
  await until('map change', () => room().mapId === map.id && guest.room().mapId === map.id)
  const settings = {}
  for (const { id, label, min } of shortMatchRules(map)) {
    const field = host.getByRole('spinbutton', { name: label })
    await field.fill(String(min))
    await field.press('Enter')
    settings[id] = min
  }
  const plan = await host.evaluate(async () => (await fetch('/play/arena/sluice/package.json')).json())
  const files = [...plan.core, ...plan.map].filter(f => f.bytes).map(f => fileURL(f.digest))
  const needed = [...new Set(files)].filter(path => !loaded.has(path))
  assert.ok(needed.length > 0)
  assert.deepEqual(guest.files, [])
  async function play(action, downloads) {
    const start = Date.now()
    await button(host, action).click()
    const screen = await guest.entered(map.id)
    assert.ok(screen.info.secure)
    await until('host entered ' + map.name, () => room().phase === 'playing')
    assert.equal(room().match.id, guest.room().match.id)
    assert.equal(room().match.players.length, 2)
    assert.deepEqual(guest.files.splice(0).sort(), downloads.sort())
    await exercise(guest, screen)
    log('PASS ', action, map.name, downloads.length, 'files and controls in', Date.now() - start, 'ms')
    return room().match.id
  }
  const id = await play('Launch', needed)
  const timeout = matchBudgetMs(settings) + 50_000
  await Promise.all([host, guest.page].map(page => scoreTable(page).waitFor({ timeout })))
  assert.equal(room().result.match.id, id)
  assert.deepEqual(room().result, guest.room().result)
  await check(extended)
  log('PASS  Both players finished the new map after the original sharing deadline.')

  await waitTo(extended - 30_000, extended)
  const rematch = await play('Rematch', [])
  assert.notEqual(rematch, id)
  await until('sharing expiry', async () => (await internet(host)).state === 'off', 55_000)
  assert.ok(Date.now() >= extended - 500)
  const ended = await internet(host)
  assert.equal(ended.error, 'expired')
  assert.deepEqual(ended.guests, [])
  assert.deepEqual(ended.links, [])
  await guest.page.getByRole('heading', { name: 'Ask for a new link' }).waitFor()
  await guest.page.getByText('Internet sharing expired. Ask the host for a new link.', { exact: true }).waitFor()
  await until('only the host left', () => room().players.length === 1)
  assert.equal(room().players[0].id, room().hostId)
  assert.equal(room().match.id, rematch)
  assert.equal(room().phase, 'playing')
  assert.equal(await host.locator('iframe').count(), 1)
  await button(host, 'End match').click()
  await button(host, 'End for everyone?').click()
  await button(host, 'Launch').waitFor()
  assert.equal(room().code, party)
  log('PASS  Sharing expired during the rematch and the host stayed in the game.')
}
