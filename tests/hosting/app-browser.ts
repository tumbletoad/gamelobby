// Run with node --import tsx tests/hosting/app-browser.ts [chrome|firefox|webkit].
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
import { catalog, service } from '../rooms/support.ts'

const engine = process.argv[2] ?? 'chrome'
const browserType = { chrome: chromium, firefox, webkit }[engine]
if (!browserType) throw new Error('Choose chrome, firefox or webkit.')

// Use the actual entry point, stylesheet, catalog fetch and site policy. No game code is needed.
async function lobbySite(t: TestContext) {
  const out = await mkdtemp(fileURLToPath(new URL('./app-', import.meta.url)))
  t.after(() => rm(out, { recursive: true, force: true }))
  const site = new Site(out)
  const { html, application, styles } = await bundleWeb()
  await site.write('/', 'text/html', html)
  await site.write('/app.css', 'text/css', styles)
  await site.write('/app.js', 'text/javascript', application(catalog.revision, ''))
  await site.write('/catalog.json', 'application/json', JSON.stringify(catalog))
  for (const path of ['/test.png', '/solo.png']) {
    await site.write(path, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><circle cx="8" cy="4" r="3" fill="green"/></svg>')
  }
  await site.finish()
  return pathToFileURL(out + '/')
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true }).waitFor()
const people = (page: Page, name: string) => page.getByRole('region', { name, exact: true }).getByRole('listitem')
const answer = (page: Page, name: string) => page.getByRole('radiogroup', { name: 'Your answer' }).getByRole('radio', { name, exact: true }).check()

async function approve(page: Page, origin: string, password: string, onRefusal?: () => Promise<void>) {
  const enter = button(page, 'Enter password')
  const [access] = await Promise.all([page.context().waitForEvent('page'), enter.click()])
  try {
    const field = access.getByLabel('Server password')
    await field.waitFor()
    assert(access.url() === origin + '/access')
    assert(await access.evaluate(() => window.opener === null && !document.referrer))
    if (onRefusal) {
      await field.fill(password + 'x')
      await field.press('Enter')
      await access.getByText('Access denied. Try again.', { exact: true }).waitFor()
      await onRefusal()
      assert(await enter.isVisible() && await field.isEditable())
    }
    await field.fill(password)
    await field.press('Enter')
    await heading(access, 'Visit approved')
    await enter.waitFor({ state: 'hidden' })
  } finally {
    await access.close()
  }
}

test(engine + ' takes a party to a protected server from the lobby and brings it back', { timeout: 75_000 }, async t => {
  const root = await lobbySite(t)
  const browser = await browserType!.launch({ headless: true, ...(engine === 'chrome' && { channel: testChannel() }) })
  t.after(() => browser.close())
  const community = await listenCommunity({ catalog })
  t.after(community.close)
  const { connect, server, rooms, host } = await service(t, undefined,
    (http, catalog, source) => attachRooms(http, catalog, source, [], community))
  const origin = 'http://' + host
  const serve = await serveSite(root, [], community)
  let listed = false, invalid = false, visits = 0
  server.on('upgrade', req => {
    if (req.url === '/visit?revision=' + catalog.revision) visits++
  })
  server.on('request', (req, res) => {
    if (req.url === '/servers?gameId=example') listed = true
    void serve(req, res)
  })

  const key = randomBytes(32).toString('base64url'), password = randomBytes(12).toString('hex')
  const owner = await connect(origin, catalog.revision, host, key)
  owner.send({ type: 'create', gameId: 'example', name: 'Owner' })
  const { code } = await owner.state('lobby')
  owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await owner.state('lobby')
  const listing = await community.publish(new AbortController().signal, rooms.publicOffer(code, owner.id, key)!,
    { accountsOnly: false, password })
  assert(listing)
  await owner.state('lobby')
  const name = serverName(listing.id)
  const checkOccupancy = (players: number, spectators: number) => {
    const row = listing.refresh()
    assert.equal(row?.players, players)
    assert.equal(row?.spectators, spectators)
  }

  async function open(url: string) {
    const context = await browser.newContext()
    context.setDefaultTimeout(7500)
    context.on('weberror', () => { invalid = true })
    const page = await context.newPage()
    page.on('websocket', socket => {
      if (!socket.url().startsWith('ws://' + host + '/')) invalid = true
      const check = ({ payload }: { payload: string | Buffer }) => {
        if (payload.includes(password) || payload.includes(key)) invalid = true
      }
      socket.on('framereceived', check)
      socket.on('framesent', check)
    })
    await page.goto(url)
    return page
  }

  // Never include an invitation, a password or a one-use approval link in failure output.
  let stage = 'create party'
  try {
    const leader = await open(origin)
    await button(leader, 'Party').click()
    await leader.getByLabel('Your name').fill('Morgan')
    await button(leader, 'Create party').click()
    await heading(leader, 'Your party')
    const invite = leader.getByLabel('Invite link')
    const link = await invite.inputValue()
    assert(link.startsWith(origin + '/#join='))

    stage = 'join by invitation'
    const friend = await open(link)
    await friend.getByLabel('Your name').fill('Robin')
    await button(friend, 'Join party').click()
    await heading(friend, "Morgan's party")
    await people(leader, 'Members').filter({ hasText: 'Robin' }).waitFor()

    stage = 'list from the lobby'
    await button(leader, 'Servers').click()
    await button(leader, 'Ask party to visit ' + name).click()
    assert(listed)
    stage = 'receive the group proposal'
    await heading(leader, 'Visit this server together')
    await heading(friend, 'Morgan wants to visit a server')
    stage = 'choose Play as a guest'
    await answer(friend, 'Play')
    stage = 'receive the first approval prompt'
    await button(friend, 'Enter password').waitFor()
    stage = 'cancel the first answer'
    await button(friend, 'Cancel').click()
    await button(friend, 'Enter password').waitFor({ state: 'hidden' })
    stage = 'retry a wrong password in the same access tab'
    const members = people(leader, 'Members')
    await answer(friend, 'Play')
    await approve(friend, community.origin, password, async () => {
      await members.filter({ hasText: /Robin.*Not let in/ }).waitFor()
      assert(await button(leader, 'Go together').isDisabled())
      checkOccupancy(1, 0)
    })
    await members.filter({ hasText: /Robin.*Plays/ }).waitFor()

    stage = 'approve the player'
    await answer(leader, 'Play')
    await approve(leader, community.origin, password)
    const go = button(leader, 'Go together')
    await members.filter({ hasText: /Morgan.*Plays/ }).waitFor()
    assert(await go.isEnabled())
    stage = 'require fresh approval after switching to Watch'
    await answer(friend, 'Watch')
    await members.filter({ hasText: /Robin.*Needs password/ }).waitFor()
    assert(await go.isDisabled())
    stage = 'approve the spectator'
    await approve(friend, community.origin, password)
    assert.equal(visits, 4)
    checkOccupancy(1, 0)
    stage = 'confirm the group'
    await go.click()
    for (const page of [leader, friend]) {
      await heading(page, name)
      assert.equal(await people(page, 'Your party').count(), 2)
      const visitors = people(page, 'On this server')
      assert.equal(await visitors.count(), 3)
      assert.equal(await visitors.filter({ hasText: 'Owner' }).count(), 1)
      assert.equal(await visitors.filter({ hasText: /Robin.*Watching/ }).count(), 1)
    }
    checkOccupancy(2, 1)

    stage = 'recall the party'
    await button(leader, 'Bring everyone back').click()
    await button(leader, 'Bring everyone back?').press('Enter')
    await leader.getByRole('heading', { name: 'Your party', level: 1, exact: true }).waitFor()
    await heading(friend, "Morgan's party")
    assert(await invite.inputValue() === link)
    for (const page of [leader, friend]) assert.equal(await people(page, 'Members').count(), 2)
    checkOccupancy(1, 0)
    stage = 'check browser errors and lobby connections'
    assert(!invalid)
  } catch {
    throw new Error('Lobby visit failed at ' + stage + ' (visit sockets ' + visits + ', browser error ' + invalid + ')')
  }
})
