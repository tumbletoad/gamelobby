// Run explicitly with node --import tsx --test tests/relay/browser.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'
import { chromium, type Page } from 'playwright-core'
import { testChannel } from '../play/chromium.ts'
import type { Room } from '../../shared/protocol.ts'
import { release, revision, setup } from './support.ts'
import type {} from './client.ts'

async function phase(page: Page, expected: Room['phase']) {
  await page.waitForFunction(value => window.visitor.state.room?.phase === value, expected)
  return page.evaluate(() => window.visitor.state.room!)
}

async function script(revision: string) {
  const bundle = await build({
    entryPoints: ['tests/relay/client.ts'], platform: 'browser', bundle: true, write: false,
    define: { __GAMELOBBY_REVISION__: JSON.stringify(revision) }
  })
  return bundle.outputFiles[0].text
}

test('two invited browser contexts play and recover together over scoped loopback TLS', { timeout: 60_000 }, async t => {
  const root = await release(t, '<!doctype html><script src="/app.js"></script>', await script(revision))
  const { tls, origin, controller, open, enroll, owner, games } = await setup(t, root)
  const pub = controller()
  pub.receive(enroll)
  pub.receive(open)
  await pub.next('on')
  const browser = await chromium.launch({
    channel: testChannel(), headless: true, args: ['--ignore-certificate-errors-spki-list=' + tls.spki]
  })
  t.after(() => browser.close())
  const errors: string[] = []
  async function visit(capability: string, previous?: string, query = '') {
    const context = await browser.newContext()
    const page = await context.newPage()
    if (previous) await page.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: previous }))
    page.on('pageerror', e => errors.push(e.name))
    page.setDefaultTimeout(7500)
    const paths: string[] = []
    page.on('request', request => paths.push(new URL(request.url()).pathname))
    try { await page.goto(origin + '/' + query + '#guest=' + capability) }
    catch { throw new Error('The local invitation page failed to load.') }
    assert.equal(page.url(), origin + '/')
    assert.deepEqual(paths, ['/', '/app.js'])
    return { page, context, paths }
  }
  const link = await pub.invite()
  // A tab can outlive a release. Its module must not claim the link or look up the new catalog.
  const stale = await visit(link, await script('s'.repeat(64)))
  assert.equal(await stale.page.evaluate(() => window.visitor.join('First')), 'version')
  assert.deepEqual(stale.paths, ['/', '/app.js', '/admit'])
  assert.deepEqual(await stale.context.cookies(), [])
  await stale.context.close()
  const a = await visit(link, undefined, '?fbclid=x'), b = await visit(await pub.invite())
  assert.equal(await a.page.evaluate(async () => (await fetch('/catalog.json')).status), 403)

  // A redirect must neither receive the capability nor turn into an admission.
  await a.page.route('**/admit', route => route.fulfill({ status: 307, headers: { Location: origin + '/moved' } }),
    { times: 1 })
  assert.equal(await a.page.evaluate(() => window.visitor.join('First')), 'offline')
  assert(!a.paths.includes('/moved'))
  assert.equal(await a.page.evaluate(() => window.visitor.join('First')), 'connecting')
  await phase(a.page, 'lobby')
  await owner.state('lobby')
  const first = await a.page.evaluate(() => window.visitor.state.id)
  assert(first)
  const cookies = await a.context.cookies()
  assert(cookies.length === 1 && cookies[0].httpOnly && cookies[0].secure && cookies[0].sameSite === 'Strict')
  assert.equal(await a.page.evaluate(() => document.cookie), '')
  assert.equal(await b.page.evaluate(async () => (await fetch('/catalog.json')).status), 403)
  const stranger = await visit(link)
  assert.equal(await stranger.page.evaluate(() => window.visitor.join('Too late')), 'used')
  await stranger.context.close()
  assert.equal(await b.page.evaluate(() => window.visitor.join('Second')), 'connecting')
  await phase(b.page, 'lobby')
  const room = await owner.state('lobby')
  assert.equal(room.players.length, 3)
  const pages = [a.page, b.page]

  owner.send({ type: 'launch' })
  const loading = await owner.state('loading')
  for (const page of pages) {
    await phase(page, 'loading')
    await page.evaluate(() => window.visitor.ready())
    await owner.state('loading')
  }
  owner.send({ type: 'ready', matchId: loading.match!.id })
  assert.equal((await owner.state('loading')).ready.length, 3)
  const playing = await owner.state('playing')
  for (const page of pages) assert.deepEqual(await phase(page, 'playing'), playing)
  await a.page.evaluate(() => window.visitor.interrupt())
  assert.deepEqual((await owner.state('playing')).disconnected, [first])
  await b.page.evaluate(() => window.visitor.play(13))
  await a.page.waitForFunction(() => window.visitor.state.opens === 2)
  assert.equal(await a.page.evaluate(() => window.visitor.state.id), first)
  assert.deepEqual((await owner.state('playing')).disconnected, [])
  const scores = { [first]: 2, [room.hostId]: 0 }
  games[0].output.update(scores)
  assert.deepEqual((await owner.state('playing')).scores, scores)
  for (const page of pages) {
    await page.waitForFunction(id => window.visitor.state.room?.scores[id] === 2, first)
    assert.deepEqual((await phase(page, 'playing')).scores, scores)
  }
  await a.page.evaluate(() => window.visitor.play(29))
  const signal = AbortSignal.timeout(6000)
  while (games[0].inputs.length < 2) await wait(10, undefined, { signal })
  assert.deepEqual(games[0].inputs.map(i => [i.id, i.payload[0]]), [[room.players[2].id, 13], [first, 29]])
  games[0].output.send(Uint8Array.of(71))
  for (const page of pages) await page.waitForFunction(() => window.visitor.state.received.includes(71))
  await owner.next()
  // A winner who missed the final point must recover the full result on rejoin.
  await a.context.setOffline(true)
  let final: Room
  try {
    await a.page.evaluate(() => window.visitor.interrupt())
    assert.deepEqual((await owner.state('playing')).disconnected, [first])
    games[0].output.finish({ [first]: 3 }, {}, first, { [first]: { jumps: 34 } })
    final = await owner.state('lobby')
    assert.deepEqual(final.disconnected, [first])
    assert.equal(final.result?.winner, first)
    assert.equal(final.result?.match.id, loading.match!.id)
    assert.equal(final.result?.stats?.[first].jumps, 34)
    assert.deepEqual(await phase(b.page, 'lobby'), final)
  } finally {
    await a.context.setOffline(false)
  }
  await a.page.waitForFunction(() => window.visitor.state.opens === 3)
  assert.equal(await a.page.evaluate(() => window.visitor.state.id), first)
  const result = await owner.state('lobby')
  assert.deepEqual(result.disconnected, [])
  assert.deepEqual(result.result, final.result)
  for (const page of pages) {
    await page.waitForFunction(() => window.visitor.state.room?.disconnected.length === 0)
    assert.deepEqual(await phase(page, 'lobby'), result)
  }
  owner.send({ type: 'launch' })
  await owner.state('loading')
  for (const page of pages) await phase(page, 'loading')
  owner.send({ type: 'return' })
  await owner.state('lobby')
  for (const page of pages) {
    assert.equal((await phase(page, 'lobby')).result, null)
    const current = await page.evaluate(() => window.visitor.state)
    assert.equal(current.problem, '')
    for (const url of current.sockets) assert.equal(url, origin.replace('https:', 'wss:') + '/guest?revision=' + revision)
  }
  pub.receive({ type: 'internet-close' })
  for (const page of pages) {
    await page.waitForFunction(() => window.visitor.state.ended === 'internet-stopped')
    assert.equal(await page.evaluate(async () => (await fetch('/catalog.json')).status), 403)
    await page.reload()
    assert.equal(await page.evaluate(() => window.visitor.join('Again')), 'no-link')
    assert.equal(await page.evaluate(() => window.visitor.state.sockets.length), 0)
  }
  assert.deepEqual(errors, [])
})
