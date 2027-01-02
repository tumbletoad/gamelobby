// Nothing starts while a party answers about a server. Run with node --import tsx tests/app/asked.ts [chrome|firefox|webkit].
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, firefox, webkit, type Page } from 'playwright-core'
import { testChannel } from '../play/chromium.ts'
import { listenCommunity } from '../../relay/hosting/operator'
import { Site } from '../../scripts/site'
import { bundleWeb } from '../../scripts/stage'
import { serveSite } from '../../server/assets'
import { attachRooms } from '../../server/rooms'
import { serverName } from '../../shared/directory'
import { advanceDelay } from '../../shared/protocol'
import { codeIn } from '../../web/rules'
import { catalog, service, type Client } from '../rooms/support'

const engine = process.argv[2] ?? process.env.BROWSER ?? 'chromium'
const types: Record<string, typeof chromium | undefined> = { chrome: chromium, chromium, firefox, webkit }
const type = types[engine]!
if (!type) throw new Error('Choose chrome, firefox or webkit.')

const guide = [{ title: 'Start', text: 'Jump over the line. '.repeat(120) }]
const readable = { ...catalog, games: catalog.games.map(game => ({ ...game, guide })) }
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
const says = (page: Page, words: string) => page.locator('#launch-status').filter({ hasText: words }).waitFor()
const focused = (page: Page, id: string) => page.waitForFunction(id => document.activeElement?.id === id, id)
/** Whether the page shows all of something, and not only its edge below the launch bar. */
const inView = (page: Page, css: string) => page.waitForFunction(css => {
  const node = document.querySelector(css)!, { left, top, bottom } = node.getBoundingClientRect()
  return [top + 2, bottom - 2].every(y => node.contains(document.elementFromPoint(left + 4, y)))
}, css)

/** A party of one in a browser, beside somebody else's server. */
async function party(t: TestContext) {
  const out = await mkdtemp(fileURLToPath(new URL('./asked-', import.meta.url)))
  t.after(() => rm(out, { recursive: true, force: true }))
  const site = new Site(out), { html, application, styles } = await bundleWeb()
  await site.write('/', 'text/html', html)
  await site.write('/app.css', 'text/css', styles)
  await site.write('/app.js', 'text/javascript', application(catalog.revision, ''))
  await site.write('/catalog.json', 'application/json', JSON.stringify(readable))
  for (const path of ['/test.png', '/solo.png']) await site.write(path, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><circle cx="8" cy="4" r="3" fill="green"/></svg>')
  await site.finish()
  const browser = await type.launch({ headless: true, ...type === chromium && { channel: testChannel() } })
  t.after(() => browser.close())
  const community = await listenCommunity({ catalog })
  t.after(community.close)
  const { connect, server, rooms, host, games } = await service(t, undefined, (http, catalog, source) => attachRooms(http, catalog, source, [], community))
  const origin = 'http://' + host, serve = await serveSite(pathToFileURL(out + '/'), [], community)
  server.on('request', (request, response) => void serve(request, response))

  // Somebody else's server. Nobody gets that far here.
  const key = randomBytes(32).toString('base64url'), owner = await connect(origin, catalog.revision, host, key)
  owner.send({ type: 'create', gameId: 'example', name: 'Owner' })
  const { code } = await owner.state('lobby')
  owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await owner.state('lobby')
  const listing = await community.publish(new AbortController().signal, rooms.publicOffer(code, owner.id, key)!, { accountsOnly: false })
  assert(listing)
  const name = serverName(listing.id)

  const faults: string[] = [], seen = { rounds: 0 }
  async function open(url: string, viewport = { width: 1280, height: 720 }) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' })
    context.setDefaultTimeout(7500)
    context.on('weberror', error => faults.push(error.error().message))
    const page = await context.newPage()
    // A round that began to load counts too, also when it stops before a game starts.
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => { if (typeof payload === 'string' && payload.includes('"phase":"loading"')) seen.rounds++ }))
    await page.goto(url)
    return page
  }
  const leader = await open(origin)
  await button(leader, 'Party').click()
  await leader.getByLabel('Your name').fill('Morgan')
  await button(leader, 'Create party').click()
  await leader.locator('.ideas').getByRole('button', { name: /^Example/ }).first().click()
  await says(leader, 'Ready to launch')
  const link = await leader.getByLabel('Invite link').inputValue()
  const launch = leader.locator('#launch')
  const ask = async () => {
    await leader.locator('.rail .servers').click()
    await button(leader, 'Ask party to visit ' + name).click()
    await leader.getByRole('heading', { name: 'Visit this server together' }).waitFor()
  }
  return { leader, link, launch, ask, open, faults, seen, games, member: () => connect(origin) }
}

test(engine + ': a party that answers about a server starts nothing until its leader cancels', { timeout: 75_000 }, async t => {
  const { leader, link, launch, ask, open, faults, seen } = await party(t)
  async function join(name: string, viewport?: { width: number; height: number }) {
    const page = await open(link, viewport)
    await page.getByLabel('Your name').fill(name)
    await button(page, 'Join party').click()
    await page.getByRole('heading', { name: 'Morgan\'s party' }).waitFor()
    return page
  }
  // The second friend has a small window, where a guide covers the page.
  const seated = await join('Robin'), out2 = await join('Kit', { width: 700, height: 480 })
  await button(out2, 'Sit out').click()
  await says(out2, 'You are sitting out.')

  // Kit reads the guide over a page that is scrolled down, and answers from there.
  await out2.locator('.scroll').evaluate(node => node.scrollTo(0, node.scrollHeight))
  await out2.evaluate(() => document.querySelector<HTMLElement>('.to-guide')!.click())
  await out2.locator('.documents').waitFor()
  assert.ok(await out2.locator('.content .scroll').first().evaluate(node => node.scrollTop > 200), 'the page below the guide is scrolled')
  await ask()
  await button(out2, 'Answer').focus()
  await out2.keyboard.press('Enter')
  await focused(out2, 'visit-title')
  await inView(out2, '#visit-title')
  await out2.locator('.documents').waitFor({ state: 'detached' })

  for (const page of [seated, out2]) {
    await says(page, 'Waiting for Morgan to decide about the server.')
    assert.equal(await button(page, /^Cancel/).count(), 0, 'only the leader can cancel')
  }
  await says(leader, 'Cancel the visit before starting a round.')
  assert.ok(await launch.isDisabled())

  // From the bar, with the keyboard. A key that is still down starts nothing.
  await button(leader, 'Cancel visit').focus()
  await leader.keyboard.down('Enter')
  await focused(leader, 'launch-status')
  for (let n = 0; n < 5; n++) await leader.keyboard.down('Enter')
  await leader.keyboard.up('Enter')
  await says(leader, 'Ready to launch')
  assert.ok(await launch.isEnabled())
  await says(seated, 'Waiting for Morgan to launch.')
  await says(out2, 'You are sitting out.')
  assert.equal(seen.rounds, 0, 'no round began')

  // The card cancels too, and then the same party can start.
  await ask()
  await button(leader, 'Cancel').click()
  await leader.getByRole('heading', { name: 'Visit this server together' }).waitFor({ state: 'detached' })
  await launch.click()
  await leader.waitForFunction(() => !document.querySelector('#launch'))
  assert.ok(seen.rounds > 0, 'this test notices a round')
  assert.deepEqual(faults, [])
})

test(engine + ': a question about a server ends the countdown to the next round for good', { timeout: 75_000 }, async t => {
  const { leader, link, launch, ask, faults, seen, games, member } = await party(t)
  // Robin plays without a page, so a whole round takes no game files.
  const robin = await member()
  const until = async (client: Client, phase: 'lobby' | 'loading' | 'playing') => { for (;;) { const room = await client.state(); if (room.phase === phase) return room } }
  robin.send({ type: 'join', name: 'Robin', code: codeIn(new URL(link).hash) })
  const { mapId } = await until(robin, 'lobby')
  robin.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await button(leader, 'Sit out').click()
  const auto = leader.locator('#auto-next'), countdown = leader.getByRole('timer', { name: 'Seconds until the next round' })
  await auto.click()
  await says(leader, 'Ready to launch without you.')
  await launch.click()
  const { match } = await until(robin, 'loading')
  assert.equal(match?.mapId, mapId)
  robin.send({ type: 'ready', matchId: match!.id })
  await until(robin, 'playing')
  games[0]!.output.finish({})
  await countdown.waitFor()
  await says(leader, 'The next round starts automatically, without you.')

  const begun = seen.rounds
  await ask()
  await says(leader, 'Cancel the visit before starting a round.')
  await countdown.waitFor({ state: 'detached' })
  assert.ok(await launch.isDisabled())
  await leader.waitForTimeout(advanceDelay + 500)
  await says(leader, 'Cancel the visit before starting a round.')
  assert.equal(seen.rounds, begun, 'the old countdown starts nothing')

  await button(leader, 'Cancel visit').click()
  await says(leader, 'Ready to launch without you.')
  assert.equal(await countdown.count(), 0, 'cancelling starts no countdown either')
  assert.ok(await auto.isChecked(), 'the choice for later rounds stays')
  await launch.click()
  assert.equal((await until(robin, 'loading')).match?.mapId, 'coop')
  assert.deepEqual(faults, [])
})
