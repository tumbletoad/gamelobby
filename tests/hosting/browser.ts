// Run with node --import tsx tests/hosting/browser.ts [chrome|firefox|webkit].
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { chromium, firefox, webkit, type Page } from 'playwright-core'
import { testChannel } from '../play/chromium.ts'
import { createAccounts } from '../../relay/accounts/service'
import { listenCommunity } from '../../relay/hosting/operator'
import { createDirectoryReader } from '../../server/directory'
import { attachRooms } from '../../server/rooms'
import { catalog, service } from '../rooms/support.ts'
import type {} from './browser-client.ts'

const engine = process.argv[2] ?? 'chrome'
const browserType = { chrome: chromium, firefox, webkit }[engine]
if (!browserType) throw new Error('Choose chrome, firefox or webkit.')
const password = randomBytes(12).toString('hex')

async function until(check: () => boolean) {
  const end = performance.now() + 5000
  while (!check()) {
    if (performance.now() > end) throw new Error('Host did not settle')
    await delay(20)
  }
}

async function approve(page: Page, operator: string, address: string, mail: string[], retry = false) {
  const [access] = await Promise.all([
    page.context().waitForEvent('page'), page.getByRole('link', { name: 'Approve' }).click()
  ])
  await access.getByLabel('Email address').waitFor()
  assert(access.url() === operator + '/access')
  assert(await access.evaluate(() => window.opener === null && !document.referrer))
  const n = mail.length
  async function enter(label: string, value: string) {
    await access.getByLabel(label).fill(value)
    await access.getByLabel(label).press('Enter')
  }
  await enter('Email address', address + '@example.invalid')
  await access.getByLabel('Sign-in code').waitFor()
  assert.equal(mail.length, n + 1)
  await enter('Sign-in code', mail[n])
  if (retry) {
    await enter('Server password', 'wrong')
    await access.getByRole('alert').filter({ hasText: 'Access denied.' }).waitFor()
  }
  await enter('Server password', password)
  await access.getByRole('heading', { name: 'Visit approved' }).waitFor()
  await page.waitForFunction(() => !document.querySelector('#access')!.hasAttribute('href'))
  await access.close()
}

async function check(page: Page) {
  assert(await page.evaluate(() => {
    const { home, away } = window.visitFixture
    return !home.privateFields && !away.privateFields && !home.errors.length && !away.errors.length &&
      !home.closed && !home.drops && !location.search && !location.hash && !sessionStorage.length && !localStorage.length
  }))
}

test(engine + ' lists, approves and restores visitors without losing the private party', { timeout: 90_000 }, async t => {
  const bundle = await build({ entryPoints: ['tests/hosting/browser-client.ts'], platform: 'browser', bundle: true, write: false })
  const browser = await browserType!.launch({ headless: true, ...(engine === 'chrome' && { channel: testChannel() }) })
  t.after(() => browser.close())
  const mail: string[] = []
  const accounts = createAccounts({ deliver: async message => { mail.push(message.code) } })
  const community = await listenCommunity({ catalog, accounts })
  t.after(async () => { await community.close(); accounts.close() })
  const { connect, server, rooms, games, host } = await service(t, undefined,
    (http, catalog, source) => attachRooms(http, catalog, source, [], community))
  const origin = 'http://' + host
  const directory = createDirectoryReader(community)
  const routes: Duplex[] = []
  let invalid = false
  server.on('upgrade', (req, socket) => {
    if (req.url === '/visit?revision=' + catalog.revision) routes.push(socket)
    else if (req.url !== '/ws?revision=' + catalog.revision) invalid = true
    if (req.headers.origin !== origin) invalid = true
  })
  server.on('request', (req, res) => {
    if (req.url?.startsWith('/servers?')) return void directory(req, res)
    if (req.url === '/client.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle.outputFiles[0].contents)
    if (req.url !== '/') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws://" + host })
      .end('<a id="access" rel="noopener noreferrer" target="_blank" hidden>Approve</a><script src="/client.js"></script>')
  })

  async function lobby() {
    const context = await browser.newContext()
    context.setDefaultTimeout(7500)
    context.on('weberror', () => { invalid = true })
    await context.addCookies([{ name: 'unrelated', value: 'sample', url: origin }])
    const page = await context.newPage()
    page.on('websocket', socket => {
      socket.on('framereceived', ({ payload }) => {
        if (payload.includes(password)) invalid = true
      })
    })
    await page.goto(origin)
    await page.evaluate(({ catalog, operator }) => {
      window.visitFixture = window.startVisitFixture(catalog, operator)
    }, { catalog, operator: community.origin })
    return page
  }

  // Only the separate approval tab needs the password. The owner marker stays here.
  const key = randomBytes(32).toString('base64url')
  const owner = await connect(origin, catalog.revision, host, key)
  owner.send({ type: 'create', gameId: 'example', name: 'Owner' })
  const { code } = await owner.state('lobby')
  owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await owner.state('lobby')
  const listing = await community.publish(new AbortController().signal, rooms.publicOffer(code, owner.id, key)!,
    { accountsOnly: true, password })
  assert(listing)
  await owner.state('lobby')

  // Do not put the challenge, password or one-time code in the test report, even on a failed fill or navigation.
  let stage = 'solo access'
  try {
    const solo = await lobby()
    await solo.evaluate(() => window.visitFixture.solo())
    await approve(solo, community.origin, 'solo', mail, true)
    await solo.waitForFunction(() => window.visitFixture.away.opens === 1)
    const seat = await solo.evaluate(() => window.visitFixture.away.id)
    assert.equal(routes.length, 1)
    stage = 'solo recovery'
    routes[0].destroy()
    await solo.waitForFunction(() => window.visitFixture.away.opens === 2)
    assert(await solo.evaluate(id => {
      const { away } = window.visitFixture
      return away.id === id && away.drops === 1 && away.room?.seats.includes(id) && !away.closed
    }, seat))
    await check(solo)
    await solo.evaluate(() => window.visitFixture.leave())
    await until(() => listing.refresh()?.players === 1)
    await solo.context().close()

    stage = 'private invitation'
    const leader = await lobby(), friend = await lobby()
    const party = [leader, friend]
    await leader.evaluate(() => window.visitFixture.join('Leader'))
    await leader.waitForFunction(() => window.visitFixture.home.room)
    const invite = await leader.evaluate(() => window.visitFixture.home.room!.code)
    await friend.evaluate(code => window.visitFixture.join('Friend', code), invite)
    for (const page of party) await page.waitForFunction(() => window.visitFixture.home.room?.players.length === 2)
    await friend.evaluate(() => window.visitFixture.send({
      type: 'queue-add', gameId: 'example', mapId: 'sides', position: 'end'
    }))
    for (const page of party) await page.waitForFunction(() => window.visitFixture.home.room?.queue.length === 2)
    const before = await leader.evaluate(() => window.visitFixture.home.room!)
    await leader.evaluate(() => window.visitFixture.propose())
    for (const page of party) await page.waitForFunction(() => window.visitFixture.home.room?.proposal)
    const id = await leader.evaluate(() => window.visitFixture.home.room!.proposal!.id)
    for (const page of party) {
      stage = page === leader ? 'player approval' : 'spectator approval'
      const choice = page === leader ? 'play' : 'watch'
      await page.evaluate(({ id, choice }) => window.visitFixture.send({ type: 'answer', id, choice }), { id, choice } as const)
      await approve(page, community.origin, choice, mail)
      await page.waitForFunction(() => {
        const { home } = window.visitFixture
        return home.room?.proposal?.answers[home.id]?.access === 'approved'
      })
      assert(await page.evaluate(() => !window.visitFixture.away.room))
    }
    assert.equal(listing.refresh()?.players, 1)
    stage = 'group confirmation'
    await leader.waitForFunction(() => Object.values(window.visitFixture.home.room!.proposal!.answers)
      .filter(answer => answer.access === 'approved').length === 2)
    await leader.evaluate(id => window.visitFixture.send({ type: 'confirm', id }), id)
    for (const page of party) await page.waitForFunction(() =>
      window.visitFixture.home.room?.visiting?.members.length === 2 && window.visitFixture.away.opens === 1)
    const player = await leader.evaluate(() => window.visitFixture.away.id)
    const watcher = await friend.evaluate(() => window.visitFixture.away.id)
    const joined = await leader.evaluate(() => window.visitFixture.away.room!)
    assert.deepEqual(joined.seats, [owner.id, player])
    assert.deepEqual(joined.publicServer?.watchOnly, [watcher])
    assert(!before.players.some(p => p.id === player || p.id === watcher))

    stage = 'public loading barrier'
    owner.send({ type: 'launch' })
    for (const page of party) await page.waitForFunction(() => window.visitFixture.away.room?.phase === 'loading')
    const matchId = await leader.evaluate(() => window.visitFixture.away.room!.match!.id)
    owner.send({ type: 'ready', matchId })
    await leader.evaluate(matchId => window.visitFixture.sendAway({ type: 'ready', matchId }), matchId)
    for (const page of party) await page.waitForFunction(() => window.visitFixture.away.room?.phase === 'playing')
    stage = 'spectator recovery'
    await friend.evaluate(matchId => window.visitFixture.sendAway({ type: 'watching', matchId, active: true }), matchId)
    await until(() => !!games[0].output.spectators)
    assert.equal(routes.length, 4)
    routes[3].destroy()
    await friend.waitForFunction(() => window.visitFixture.away.opens === 2)
    assert(await friend.evaluate(id => {
      const { away } = window.visitFixture
      return away.id === id && away.drops === 1 && away.room?.publicServer?.watchOnly.includes(id)
    }, watcher))
    await until(() => !!games[0].output.spectators)
    stage = 'player recovery during play'
    assert.equal(routes.length, 5)
    routes[2].destroy()
    await leader.waitForFunction(() => window.visitFixture.away.opens === 2)
    assert(await leader.evaluate(({ player, matchId }) => {
      const { away } = window.visitFixture
      return away.id === player && away.drops === 1 && away.room?.phase === 'playing' &&
        away.room.match?.id === matchId && away.room.seats[1] === player &&
        !away.room.publicServer?.watchOnly.includes(player)
    }, { player, matchId }))
    await until(() => !!games[0].output.spectators)
    stage = 'input and snapshot separation'
    for (const page of [friend, leader]) {
      await page.evaluate(({ matchId, byte }) => window.visitFixture.sendAway({
        type: 'data', matchId, payload: Uint8Array.of(byte)
      }), { matchId, byte: page === friend ? 9 : 7 })
    }
    await until(() => games[0].inputs.length > 0)
    games[0].output.send(Uint8Array.of(1))
    games[0].output.sendSpectators!(Uint8Array.of(42))
    for (const page of party) await page.waitForFunction(() => window.visitFixture.away.packets.length > 0)
    stage = 'public rotation'
    games[0].output.finish({})
    for (const page of party) await page.waitForFunction(() => window.visitFixture.away.room?.mapId === 'coop')
    // Both clients have now read past every game packet on their own ordered socket.
    assert.deepEqual(await leader.evaluate(() => window.visitFixture.away.packets), [1])
    assert.deepEqual(await friend.evaluate(() => window.visitFixture.away.packets), [42])
    assert.deepEqual(games[0].inputs.map(i => [i.id, ...i.payload]), [[player, 7]])
    stage = 'private recall'
    owner.send({ type: 'return', roundId: matchId })
    await leader.evaluate(id => window.visitFixture.send({ type: 'back', id, all: true }), id)
    for (const page of party) {
      await page.waitForFunction(() => window.visitFixture.away.closed === 'The visit ended.' && !window.visitFixture.home.room?.visiting)
      const home = await page.evaluate(() => window.visitFixture.home.room!)
      assert.equal(home.code, invite)
      assert.deepEqual(home.queue, before.queue)
      assert.deepEqual(home.seats, before.seats)
      await check(page)
    }
    await until(() => listing.refresh()?.players === 1 && listing.refresh()?.spectators === 0)
    stage = 'private launch after recall'
    await leader.evaluate(() => window.visitFixture.send({ type: 'launch' }))
    for (const page of party) {
      await page.waitForFunction(() => window.visitFixture.home.room?.phase === 'loading')
      await page.evaluate(() => {
        const { send, home } = window.visitFixture
        send({ type: 'ready', matchId: home.room!.match!.id })
      })
    }
    for (const page of party) await page.waitForFunction(() => window.visitFixture.home.room?.phase === 'playing')
    assert.deepEqual(games[1].match.players.map(p => p.id), before.seats)
    stage = 'private finish and advance'
    games[1].output.finish({ [before.hostId]: 1 })
    for (const page of party) {
      await page.waitForFunction(() => window.visitFixture.home.room?.mapId === 'sides')
      const home = await page.evaluate(() => window.visitFixture.home.room!)
      assert.equal(home.phase, 'lobby')
      assert.equal(home.result?.match.id, games[1].match.id)
      assert.equal(home.queue[0].id, before.queue[1].id)
      await check(page)
    }
    stage = 'origin and script checks'
    assert.equal(routes.length, 6)
    assert.equal(mail.length, 3)
    assert(!invalid)
  } catch {
    throw new Error('Visitor exercise failed during ' + stage)
  } finally {
    listing.close()
  }
})
