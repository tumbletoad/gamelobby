// Run with node --import tsx tests/network/browser.ts [chrome|firefox|webkit].
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import { build } from 'esbuild'
import { chromium, firefox, webkit, type Page } from 'playwright-core'
import type { Room } from '../../shared/protocol.ts'
import { catalog } from '../rooms/support.ts'
import { testChannel } from '../play/chromium.ts'
import { bundleHost } from './bundle.ts'
import type {} from './client.ts'

async function waitPhase(page: Page, phase: Room['phase']) {
  await page.waitForFunction(value => window.probe.state.room?.phase === value, phase)
  return page.evaluate(() => window.probe.state.room!)
}

async function check() {
  const name = process.argv[2] ?? 'chrome'
  const engine = { chrome: chromium, firefox, webkit }[name]
  if (!engine) throw new Error('Choose chrome, firefox or webkit.')
  const bundle = await build({ entryPoints: ['tests/network/client.ts'], platform: 'browser', bundle: true, write: false })
  const { attach, authority, cleanup } = await bundleHost()
  const browsers = await engine.launch({ headless: true, ...(name === 'chrome' && { channel: testChannel() }) })
  const routes = new Map<string, Duplex>()
  const errors: string[] = []
  const server = createServer((request, response) => {
    if (request.url === '/client.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle.outputFiles[0].contents)
    } else {
      const current = request.url === '/old' ? { ...catalog, revision: 'old' } : catalog
      response.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<!doctype html><script>window.catalog=${JSON.stringify(current)}</script><script src="/client.js"></script>`)
    }
  })
  server.on('upgrade', (request, socket) => {
    const key = new URL(request.url!, 'http://localhost').searchParams.get('slot') ?? 'leader'
    routes.set(key, socket)
  })
  attach(server, catalog, authority)
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    async function open(path: string) {
      const context = await browsers.newContext()
      const page = await context.newPage()
      page.setDefaultTimeout(12_000)
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(`http://127.0.0.1:${(address as { port: number }).port}${path}`)
      return page
    }

    const old = await open('/old')
    await old.waitForFunction(() => window.probe.state.error.includes('Reload'))
    await old.context().close()
    const invalid = await open('/#join=00000000')
    await invalid.waitForFunction(() => window.probe.state.error === 'room-not-found')
    await invalid.context().close()
    const leader = await open('/')
    const { code } = await waitPhase(leader, 'lobby')
    const guest = await open('/#join=' + code)
    const players = [leader, guest]
    for (const player of players) await player.waitForFunction(() => window.probe.state.room?.players.length === 2)
    for (const player of players) {
      const empty = await waitPhase(player, 'lobby')
      assert.equal(empty.gameId, undefined)
      assert.deepEqual(empty.seats, [])
    }
    const original = await guest.evaluate(() => window.probe.state.id)
    await leader.evaluate(() => {
      window.probe.command({ type: 'select', gameId: 'example', mapId: 'solo' })
      window.probe.command({ type: 'mode', modeId: 'pairs' })
      window.probe.command({ type: 'teams', policy: 'shuffle' })
    })
    for (const player of players) await player.waitForFunction(() => {
      const room = window.probe.state.room
      return room?.modeId === 'pairs' && room.teamPolicy === 'shuffle'
    })
    await leader.evaluate(() => window.probe.command({ type: 'launch' }))
    const loading = await waitPhase(leader, 'loading')
    assert.deepEqual(loading, await waitPhase(guest, 'loading'))
    assert.equal(loading.match?.modeId, 'pairs')
    assert.deepEqual(loading.match?.players.map(p => p.team).sort(), ['sea', 'sun'])
    await guest.evaluate(matchId => window.probe.command({ type: 'progress', matchId, percent: 36 }), loading.match!.id)
    await leader.evaluate(matchId => window.probe.command({ type: 'preparing', matchId, percent: 100 }), loading.match!.id)
    for (const player of players) {
      await player.waitForFunction(({ hostId, guestId }) => {
        const { loading } = window.probe.state.room!
        return loading?.[hostId]?.step === 'prepare' && loading[guestId]?.step === 'download'
      }, { hostId: loading.hostId, guestId: original })
      const room = await waitPhase(player, 'loading')
      assert.deepEqual(room.loading, {
        [loading.hostId]: { step: 'prepare', percent: 100 }, [original]: { step: 'download', percent: 36 }
      })
      assert.deepEqual(room.ready, [])
    }
    await leader.evaluate(() => window.probe.command({ type: 'ready', matchId: window.probe.state.room!.match!.id }))
    await guest.waitForFunction(() => window.probe.state.room?.ready.length === 1)
    await guest.evaluate(() => { window.probe.state.readyDuringDrop = true })
    routes.get('guest')!.destroy()
    for (const player of players) {
      const playing = await waitPhase(player, 'playing')
      assert.equal(playing.match?.id, loading.match?.id)
      assert.equal(playing.loading, undefined)
    }
    const resumed = await guest.evaluate(() => window.probe.state)
    assert.equal(resumed.id, original)
    assert.equal(resumed.drops, 1)
    assert.equal(resumed.opens, 2)
    assert.equal(resumed.privateFieldsSeen, false)

    // The party leader's renderer may freeze. The guest and worker must remain active.
    const cdp = name === 'chrome' ? await leader.context().newCDPSession(leader) : null
    await guest.bringToFront()
    await cdp?.send('Page.setWebLifecycleState', { state: 'frozen' })
    try {
      await guest.evaluate(() => window.probe.act(2))
      await guest.waitForFunction(() => window.probe.state.ticks.length === 1)
      routes.get('guest')!.destroy()
      await guest.waitForFunction(() => window.probe.state.opens === 3)
      await setTimeout(200)
      await guest.evaluate(() => window.probe.act(2))
      await guest.waitForFunction(() => window.probe.state.ticks.length === 2)
      const ticks = await guest.evaluate(() => window.probe.state.ticks)
      assert(ticks[1] > ticks[0])
      await guest.evaluate(() => { for (let i = 0; i < 3; i++) window.probe.act(1) })
      assert.equal((await waitPhase(guest, 'lobby')).result?.winner, original)
    } finally { await cdp?.send('Page.setWebLifecycleState', { state: 'active' }) }
    const result = await waitPhase(leader, 'lobby')
    assert.equal(result.result?.scores[original], 3)
    assert.deepEqual(result, await waitPhase(guest, 'lobby'))
    await leader.evaluate(() => window.probe.command({ type: 'mode', modeId: null }))
    for (const player of players) {
      await player.waitForFunction(() => window.probe.state.room?.modeId === undefined)
      const selection = await waitPhase(player, 'lobby')
      assert.deepEqual(selection.result, result.result)
      assert.equal(selection.result?.match.modeId, 'pairs')
      assert(selection.players.every(p => p.team === null))
    }
    // The party leader can organize and end a match while the guest plays alone.
    await leader.evaluate(() => window.probe.command({ type: 'seat', seated: false }))
    await leader.waitForFunction(() => window.probe.state.room?.seats.length === 1)
    await leader.evaluate(() => window.probe.command({ type: 'launch' }))
    const second = await waitPhase(guest, 'loading')
    assert.notEqual(second.match?.id, loading.match?.id)
    assert.equal(second.match?.hostId, original)
    assert.deepEqual(second.seats, [original])
    await guest.evaluate(() => window.probe.command({ type: 'ready', matchId: window.probe.state.room!.match!.id }))
    for (const player of players) await waitPhase(player, 'playing')
    const viewer = await open('/#join=' + code + '&watch')
    const watching = await waitPhase(viewer, 'playing')
    assert.deepEqual(watching.seats, [original])
    assert.deepEqual(watching.spectators, [await viewer.evaluate(() => window.probe.state.id)])
    await viewer.evaluate(() => {
      window.probe.command({ type: 'watching', matchId: window.probe.state.room!.match!.id, active: true })
      window.probe.act(1)
    })
    await viewer.waitForFunction(() => window.probe.state.views > 0)
    routes.get('viewer')!.destroy()
    await viewer.waitForFunction(() => window.probe.state.opens === 2)
    const views = await viewer.evaluate(() => window.probe.state.views)
    await viewer.waitForFunction(before => window.probe.state.views > before, views)
    await leader.evaluate(() => window.probe.act(3)) // Would crash the fixture if it reached the authority.
    await guest.evaluate(() => window.probe.act(2))
    await guest.waitForFunction(() => window.probe.state.ticks.length === 3)
    await leader.evaluate(() => window.probe.command({ type: 'return' }))
    for (const player of [...players, viewer]) {
      assert.equal((await waitPhase(player, 'lobby')).result, null)
      assert.equal(await player.evaluate(() => window.probe.state.error), '')
    }
    await viewer.evaluate(() => window.probe.close())
    await guest.waitForFunction(() => window.probe.state.room?.players.length === 2)
    await viewer.context().close()
    await leader.reload()
    await guest.waitForFunction(() => window.probe.state.room?.hostId === window.probe.state.id)
    assert.equal((await waitPhase(guest, 'lobby')).players.length, 1)
    assert.notEqual((await waitPhase(leader, 'lobby')).code, code)
    await leader.evaluate(() => window.probe.close())
    await guest.evaluate(() => window.probe.close())
    assert.deepEqual(errors, [])
    console.log(`${name} ${browsers.version()} passed. Empty party, invitation, revision, mode, shuffle, shared loading progress, readiness, two player resumes, scoring, rule change, sitting out, late spectator and resume, return and host transfer. Host ${cdp ? 'frozen' : 'silent'}.`)
  } finally {
    await browsers.close()
    for (const socket of routes.values()) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await cleanup()
  }
}
await check()
