import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, firefox, webkit } from 'playwright-core'
import { host } from './host.mjs'
import { arena } from './play/arena.mjs'
import { visit, button, label, exercise } from './play/seat.mjs'
import { fileURL } from '../shared/package.ts'

const { values } = parseArgs({ options: {
  full: { type: 'boolean' }, four: { type: 'boolean' }, delay: { type: 'boolean' },
  capture: { type: 'boolean' }, http: { type: 'boolean' }, dist: { type: 'string', default: 'dist' }
} })
const engine = process.env.BROWSER || 'chromium'
const captures = values.capture ? join('.audit', 'screens', engine + (values.http ? '-http' : '')) : undefined
const viewport = values.four ? { width: 992, height: 640 } : { width: 1280, height: 800 }
const { driver } = await arena(resolve(values.dist))
assert.ok(driver.unpackInput && driver.Button, 'Rebuild Arena and the lobby to include the input decoder')
const service = await host(resolve(values.dist))
const start = values.http ? service.base.replace('127.0.0.1', 'local-fixture.test') : service.base
const party = []
let browser

async function manifest(map) {
  const url = new URL('play/arena/' + map + '/package.json', service.base)
  const { core, map: files } = await (await fetch(url)).json()
  const paths = group => group.map(f => fileURL(f.digest))
  return { core: paths(core), map: paths(files) }
}

async function endRound(page) {
  await button(page, 'End match').click()
  await button(page, 'End for everyone?').click()
  await Promise.all(party.map(async s => {
    // Guests can already leave while playing. Wait for their own party page,
    // even when the leader received the new state a few frames earlier.
    await s.page.getByRole('region', { name: 'Players', exact: true }).waitFor()
    await s.page.locator('iframe').waitFor({ state: 'detached' })
    assert.equal(s.room().phase, 'lobby')
  }))
  await button(page, 'Launch').waitFor()
}

async function choose(page, map) {
  await button(page, 'Change map').click()
  await page.getByRole('dialog').locator('.choice', { hasText: map }).click()
  await button(page, 'Use this map').click()
  await Promise.all(party.map(s => s.page.getByRole('heading', { name: map, level: 2, exact: true }).waitFor()))
}

async function launch(map, action, expected) {
  const t = performance.now()
  await button(party[0].page, action).click()
  const games = await Promise.all(party.map(s => s.entered(map)))
  const ms = Math.round(performance.now() - t)
  const id = party[0].room().match.id
  const timing = []
  for (const seat of party) {
    const room = seat.room()
    assert.equal(room.match.id, id)
    assert.equal(room.ready.length, party.length)
    assert.equal(room.match.players.length, party.length)
    assert.equal(room.match.mapId, map)
    assert.deepEqual(new Set(seat.files.splice(0)), new Set(expected), seat.name + ' package selection')
    const { loading, fetched, ready } = seat.matches.at(-1)
    assert.ok(loading <= fetched && fetched <= ready, 'All bytes verified before ready')
    timing.push({ name: seat.name, downloadAndVerifyMs: Math.round(fetched - loading), initializeMs: Math.round(ready - fetched) })
  }
  console.log('PASS ', map, action, ms + ' ms', games.map(g => g.info.backend).join(', '), expected.length + ' files per seat')
  console.log('Each seat', timing)
  return games
}

try {
  assert.ok(!values.http || engine === 'chromium', 'The HTTP fixture uses Chromium host mapping')
  const [sluice, heliostat] = await Promise.all([manifest('sluice'), manifest('heliostat')])
  assert.deepEqual(sluice.core, heliostat.core)
  browser = await { chromium, firefox, webkit }[engine].launch(engine === 'chromium' ? {
    channel: process.env.BROWSER_CHANNEL || 'chrome',
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--host-resolver-rules=MAP local-fixture.test 127.0.0.1', '--no-proxy-server']
  } : {})
  console.log(engine, browser.version(), values.http ? 'HTTP' : 'loopback')
  const startVisit = performance.now()
  const leader = await visit(browser, start, 'Morgan', { driver, captures, viewport })
  party.push(leader)
  const { page } = leader
  await leader.picture('games')
  await page.locator('.game', { hasText: 'Arena' }).getByRole('button', { name: 'Create party' }).click()
  const link = await label(page, 'Invite link').inputValue()
  assert.match(link, /#join=[A-Z2-9]{8}$/)
  for (const name of (values.four ? ['River', 'Kit', 'Ash'] : ['River'])) {
    const member = await visit(browser, link, name, { driver, captures, viewport, lag: name === 'River' && values.delay ? 45 : 0 })
    party.push(member)
    await button(member.page, 'Join party').click()
    await page.locator('.board .name', { hasText: name }).waitFor()
    await member.page.getByRole('heading', { name: /'s party$/ }).waitFor()
    assert.equal(await button(member.page, 'Launch').count(), 0)
  }
  assert.ok(party.every(s => s.files.length === 0), 'No game payloads while in the party')
  await leader.picture('party')
  const initial = [...sluice.core, ...sluice.map]
  const first = await launch('sluice', 'Launch', initial)
  console.log('First page to all players in the match:', Math.round(performance.now() - startVisit), 'ms')
  if (values.http) assert.ok(first.every(g => g.info.backend === 'webgl2' && !g.info.secure))
  await exercise(party[1], first[1])
  await leader.picture('sluice')
  await endRound(page)
  await choose(page, 'Heliostat')
  if (values.full) {
    for (const [field, value] of [['Points to win', '20'], ['Time limit', '4']]) {
      const input = page.getByRole('spinbutton', { name: field })
      await input.fill(value)
      await input.press('Enter')
      assert.equal(await input.inputValue(), value)
    }
  }
  await leader.picture('heliostat-party')
  const second = await launch('heliostat', 'Launch', heliostat.map.filter(path => !initial.includes(path)))
  await leader.picture('heliostat')
  assert.notEqual(leader.matches[0].id, leader.matches[1].id)
  if (values.full) {
    assert.equal(leader.room().match.mapSettings.minutes, 4)
    assert.equal(leader.room().match.mapSettings.target, 20)
    await exercise(leader, second[0])
    await Promise.all(party.map(s => s.page.getByRole('region', { name: 'Scores' }).waitFor({ timeout: 310_000 })))
    const { result } = leader.room()
    assert.ok(result && result.match.id === leader.matches[1].id)
    assert.ok(result.stats && Object.keys(result.stats).length >= party.length)
    for (const s of party) assert.deepEqual(s.room().result, result)
    await leader.picture('result')
    console.log('PASS  All seats agree on winner, scores and individual statistics')
    await launch('heliostat', 'Rematch', [])
    await endRound(page)
  } else await endRound(page)
  for (const s of party) {
    assert.equal(await s.page.locator('iframe').count(), 0)
    assert.deepEqual(s.errors, [])
  }
  assert.equal(await label(page, 'Invite link').inputValue(), link)
  console.log('PASS  Same invitation, two map rulesets, verified cache and teardown')
} catch (error) {
  for (const seat of party) {
    if (seat.page.isClosed()) continue
    await seat.picture('failure').catch(() => {})
    console.error(seat.name, seat.room()?.phase, seat.room()?.note, seat.errors.slice(0, 3))
  }
  throw error
} finally {
  await browser?.close()
  await service.close()
}
