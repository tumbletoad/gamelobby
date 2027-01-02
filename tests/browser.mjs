import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, firefox, webkit } from 'playwright-core'
import { gameBrowserArgs, testChannel } from './play/chromium.ts'
import { host } from './host.mjs'
import { arena, mapsForParty, matchBudgetMs, shortMatchRules } from './play/arena.mjs'
import { visit, button, label, exercise, rebind, scoreTable, waitForGo, checkMovement, changeMap } from './play/seat.mjs'
import { observeDownload, uploadLimit } from './play/upload.ts'
import { fileURL } from '../shared/package.ts'
import { createParty } from './app/steps.ts'

const { values } = parseArgs({ options: {
  tour: { type: 'boolean' }, full: { type: 'boolean' }, four: { type: 'boolean' }, delay: { type: 'boolean' },
  together: { type: 'boolean' }, mbps: { type: 'string' }, upload: { type: 'string' },
  ahead: { type: 'string' }, capture: { type: 'boolean' },
  http: { type: 'boolean' }, dist: { type: 'string', default: 'dist' }
} })
const engine = process.env.BROWSER || 'chromium'
const mbps = values.mbps === undefined ? undefined : Number(values.mbps)
if (mbps !== undefined) {
  assert.ok(engine === 'chromium', 'The download limit needs Chrome or Edge')
  assert.ok(Number.isFinite(mbps) && mbps > 0, 'Use a positive number of Mbps')
}
const upload = values.upload === undefined ? undefined : Number(values.upload)
if (upload !== undefined) assert.ok(Number.isFinite(upload) && upload > 0, 'Use a positive upload speed in Mbps')
const ahead = values.ahead === undefined ? 0 : Number(values.ahead)
assert.ok(Number.isFinite(ahead) && ahead >= 0 && ahead <= 600, 'Use 0–600 seconds for --ahead')
const captures = values.capture ? join('.audit', 'screens', engine + (values.http ? '-http' : '')) : undefined
const four = values.four || values.together
const viewport = four ? { width: 992, height: 640 } : { width: 1280, height: 800 }
const { driver, game } = await arena(resolve(values.dist))
const maps = mapsForParty(game, four ? 4 : 2)
if (captures) {
  const covers = [game.image, ...game.maps.map(m => m.image)]
  assert.equal(new Set(covers).size, covers.length, 'Give Arena and every map their own cover')
}
const service = await host(resolve(values.dist))
const start = values.http ? service.base.replace('127.0.0.1', 'local-fixture.test') : service.base
const party = []
const played = new Set()
let browser, pipe
let guestBytes = 0

// Exercise the real packaged game as well as the small gallery fixtures.
async function cover(page, item) {
  const img = page.locator('img[src="' + item.image + '"]').first()
  await img.waitFor()
  const { active, total } = await img.evaluate(async image => {
    await image.decode()
    const share = node => {
      const { left, top, right, bottom } = node.getBoundingClientRect()
      const width = Math.max(0, Math.min(innerWidth, right) - Math.max(0, left))
      const height = Math.max(0, Math.min(innerHeight, bottom) - Math.max(0, top))
      return width * height / (innerWidth * innerHeight)
    }
    return { active: share(image), total: Array.from(document.images, share).reduce((a, b) => a + b, 0) }
  })
  assert.ok(active > 0, 'Expected a visible cover for ' + item.name)
  assert.ok(total <= 0.5, 'Game images take more than half the lobby on ' + item.name)
  console.log('Lobby images on', item.name, (total * 100).toFixed(1) + '%')
}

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
  await changeMap(page).click()
  await page.getByRole('dialog').locator('.choice', { hasText: map }).click()
  await button(page, 'Use this map').click()
  await Promise.all(party.map(s => s.page.getByRole('heading', { name: map, level: 2, exact: true }).waitFor()))
}

async function launch(map, action, expected) {
  const t = performance.now()
  await button(party[0].page, action).click()
  const games = await Promise.all(party.map(s => s.entered(map, mbps !== undefined || !!pipe)))
  const ms = Math.round(performance.now() - t)
  const id = party[0].room().match.id
  assert.ok(!played.has(id), 'Each launch has its own match ID')
  played.add(id)
  const timing = []
  for (const seat of party) {
    const room = seat.room()
    assert.equal(room.match.id, id)
    assert.equal(room.ready.length, party.length)
    assert.equal(room.match.players.length, party.length)
    assert.equal(room.match.mapId, map)
    const { bytes: packageBytes, paths } = seat.takeDownloads()
    if (seat !== party[0]) guestBytes += packageBytes
    assert.deepEqual(paths.sort(), [...expected].sort(), seat.name + ' fetches the missing files once')
    const { loading, fetched, ready } = seat.matches.at(-1)
    assert.ok(loading <= fetched && fetched <= ready, 'All bytes verified before ready')
    timing.push({ name: seat.name, combinedBodyBytes: packageBytes,
      loadingToVerifiedMs: Math.round(fetched - loading), verifiedToReadyMs: Math.round(ready - fetched) })
  }
  if (pipe) assert.ok(pipe.bytes() >= guestBytes, 'Every guest download must use the shared budget')
  console.log('PASS ', map, action, ms + ' ms', games.map(g => g.info.backend).join(', '), expected.length + ' files per seat')
  console.log('Each seat', timing)
  return games
}

try {
  assert.ok(!values.http || engine === 'chromium', 'The HTTP fixture uses Chromium host mapping')
  if (upload !== undefined) pipe = await uploadLimit(service.base, upload)
  const plans = await Promise.all(maps.map(map => manifest(map.id)))
  const downloaded = new Set()
  for (const plan of plans) assert.deepEqual(plan.core, plans[0].core)
  browser = await { chromium, firefox, webkit }[engine].launch(engine === 'chromium' ? {
    channel: testChannel(),
    args: [...gameBrowserArgs(), '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--host-resolver-rules=MAP local-fixture.test 127.0.0.1', '--no-proxy-server']
  } : {})
  console.log(engine, browser.version(), values.http ? 'HTTP' : 'loopback')
  const startVisit = performance.now()
  const leader = await visit(browser, start, 'Morgan', { driver, captures, viewport })
  party.push(leader)
  const { page } = leader
  await page.locator('.rail .games').click()
  if (captures) await cover(page, game)
  await leader.picture('games')
  await createParty(page, 'Arena')
  const link = await label(page, 'Invite link').inputValue()
  assert.match(link, /#join=[A-Z2-9]{8}$/)
  if (leader.room().mapId !== maps[0].id) await choose(page, maps[0].name)
  const guestVisit = performance.now()
  const names = four ? ['River', 'Kit', 'Ash'] : ['River']
  async function joinGuest(name) {
    const shaped = values.together || name === 'River'
    const member = await visit(browser, pipe ? pipe.link(link) : link, name, {
      driver, captures, viewport, lag: shaped && values.delay ? 45 : 0,
      mbps: shaped ? mbps : undefined
    })
    await button(member.page, 'Join party').click()
    await page.locator('.members .name', { hasText: name }).waitFor()
    await member.page.getByRole('heading', { name: /'s party$/ }).waitFor()
    assert.equal(await button(member.page, 'Launch').count(), 0)
    return member
  }
  if (values.together) party.push(...await Promise.all(names.map(joinGuest)))
  else for (const name of names) party.push(await joinGuest(name))
  console.log('Invitation to all players in the party:', Math.round(performance.now() - guestVisit), 'ms')
  assert.ok(party.every(s => s.files.length === 0), 'No game payloads while in the party')
  await leader.picture('party')
  for (const [i, map] of maps.entries()) {
    if (leader.room().mapId !== map.id) await choose(page, map.name)
    const complete = values.tour || (values.full && map.id === 'heliostat')
    const fields = complete ? shortMatchRules(map) : []
    for (const { label, min } of fields) {
      const field = page.getByRole('spinbutton', { name: label })
      await field.fill(String(min))
      await field.press('Enter')
      assert.equal(await field.inputValue(), String(min))
    }
    if (captures) await Promise.all(party.map(s => cover(s.page, map)))
    await leader.picture(map.id + '-party')
    const all = new Set([...plans[i].core, ...plans[i].map])
    const missing = [...all].filter(path => !downloaded.has(path))
    if (!i && ahead) {
      // Count all game requests together, even across a mid-download launch.
      const guests = party.slice(1)
      const readings = guests.map(s => observeDownload(s.page))
      await Promise.all(guests.map(s => s.page.getByRole('button', { name: /^Download now/ }).click()))
      await wait(1000 * ahead)
      assert.equal(leader.room().phase, 'lobby')
      assert.equal(leader.files.length, 0)
      const active = await Promise.all(guests.map(async ({ page, name }) => {
        assert.equal(await page.locator('iframe').count(), 0)
        assert.equal(await page.getByRole('button', { name: /^Try again:/ }).count(), 0, name + ' could save')
        return !!await page.getByRole('progressbar', { name: 'Downloading Arena' }).count()
      }))
      console.log('Before Launch', readings.map((read, index) => {
        const sample = read()
        if (!active[index]) assert.equal(sample.complete, missing.length, 'A finished save received every file')
        return { name: guests[index].name, downloading: active[index], ...sample }
      }))
    }
    const pressed = performance.now()
    const current = await launch(map.id, 'Launch', missing)
    if (!i && pipe) console.log('Host upload through first launch:', pipe.bytes(), 'bytes at', upload, 'Mbps shared')
    for (const path of all) downloaded.add(path)
    if (!i) console.log('First page to all players in the match:', Math.round(performance.now() - startVisit), 'ms')
    if (values.http) assert.ok(current.every(g => g.info.backend === 'webgl2' && !g.info.secure))
    const match = leader.room().match
    for (const { id, min } of fields) assert.equal(match.mapSettings[id], min)
    for (const s of party) assert.deepEqual(s.room().match, match)
    if (!i || complete) {
      const pilot = i % 2 ? 0 : 1
      if (i || !values.together) await exercise(party[pilot], current[pilot])
      else {
        // Keep the first guest's inputs independent of the last seat to draw Go.
        const signals = current.map(({ frame }) => waitForGo(frame))
        const [starts] = await Promise.all([
          Promise.all(signals),
          exercise(party[pilot], current[pilot], signals[pilot])
        ])
        console.log('Invitation to latest Go signal:', Math.round(Math.max(...starts) - guestVisit), 'ms')
        // One mouse cannot belong to four screens. Keep the pilot timing
        // independent and check the other three in sequence afterwards.
        for (const [j, seat] of party.entries()) {
          if (j !== pilot) await checkMovement(seat, current[j], starts[j])
        }
        console.log('Control checks in sequence after the pilot', starts.map((go, j) => {
          const { firstMovement, displaced } = party[j].matches.at(-1)
          return { name: party[j].name, inviteToGoMs: Math.round(go - guestVisit),
            commandToConfirmedMs: Math.round(displaced - firstMovement) }
        }))
      }
      if (!i) {
        const { firstMovement, go, displaced } = party[pilot].matches.at(-1)
        assert.ok(go > startVisit)
        console.log('First page to', party[pilot].name, 'seeing Go:', Math.round(go - startVisit), 'ms')
        console.log('First page to guest movement command:', Math.round(firstMovement - startVisit), 'ms')
        console.log('First page to confirmed movement at guest:', Math.round(displaced - startVisit), 'ms')
        console.log('Invitation to confirmed movement for', party[pilot].name, Math.round(displaced - guestVisit), 'ms')
        console.log('Launch to confirmed movement for', party[pilot].name, Math.round(displaced - pressed), 'ms')
        await rebind(party[pilot], current[pilot], leader, game)
      }
    }
    await leader.picture(map.id)
    if (complete) {
      const timeout = matchBudgetMs(match.mapSettings)
      await Promise.all(party.map(s => scoreTable(s.page).waitFor({ timeout })))
      const { result } = leader.room()
      assert.equal(result?.match.id, match.id)
      assert.ok(result.stats && Object.keys(result.stats).length >= party.length)
      const columns = [...(game.stats ?? []), ...(map.stats ?? [])]
      for (const s of party) {
        assert.deepEqual(s.room().result, result)
        const table = scoreTable(s.page)
        assert.deepEqual(await table.getByRole('columnheader').allTextContents(),
          ['Player', ...columns.map(column => column.label), 'Score'])
        for (const team of map.teams) {
          const row = table.getByRole('row').filter({ has: s.page.getByRole('rowheader', { name: team.name, exact: true }) })
          const score = String(result.teamScores[team.id] ?? 0)
          const expected = map.teamScoreLabel ? [map.teamScoreLabel + ' ' + score] : [...columns.map(() => ''), score]
          assert.deepEqual(await row.getByRole('cell').allTextContents(), expected,
            s.name + ' reading ' + team.name + ' on ' + map.id)
        }
        // Check the numbers players actually see, including a zero accuracy.
        for (const { id, name } of match.players) {
          const row = table.getByRole('row').filter({ has: s.page.getByRole('rowheader', { name, exact: true }) })
          const cells = columns.map(column => {
            const value = result.stats[id]?.[column.id] ?? 0
            return column.format === 'percent' ? value + '%' : String(value)
          })
          assert.deepEqual(await row.getByRole('cell').allTextContents(),
            [...cells, String(result.scores[id] ?? 0)], s.name + ' reading ' + name + ' on ' + map.id)
        }
      }
      await leader.picture(map.id + '-result')
      console.log('PASS ', map.id, 'winner, scores and individual statistics agree on all seats')
      await launch(map.id, 'Rematch', [])
    }
    await endRound(page)
  }
  for (const s of party) {
    assert.equal(await s.page.locator('iframe').count(), 0)
    assert.deepEqual(s.errors, [])
  }
  assert.equal(await label(page, 'Invite link').inputValue(), link)
  console.log('PASS  Same invitation,', maps.length, 'map rulesets, verified cache and teardown')
} catch (error) {
  for (const seat of party) {
    if (seat.page.isClosed()) continue
    await seat.picture('failure').catch(() => {})
    console.error(seat.name, seat.room()?.phase, seat.room()?.note, seat.errors.slice(0, 3))
  }
  throw error
} finally {
  await browser?.close()
  await pipe?.close()
  await service.close()
}
