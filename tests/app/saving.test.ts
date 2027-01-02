import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog } from '../../sdk/index'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import type { Room } from '../../shared/protocol'
import { clearPackageCache, saveCore } from '../../web/packages'
import { catalog } from './fixtures'

const store: Record<string, string> = {}
Object.assign(globalThis, {
  localStorage: { getItem: (key: string) => store[key] ?? null, setItem(key: string, text: string) { store[key] = text }, removeItem(key: string) { delete store[key] } },
  window: { addEventListener() {} }, location: { hash: '', host: 'here', origin: 'http://here', pathname: '/' },
  // A real one would keep this process waiting.
  BroadcastChannel: class { postMessage() {} }
})
const { Lobby } = await import('../../web/lobby')

/** A game with maps of this many bytes, on a browser without storage of its own. */
function open(t: { after(run: () => void): void; mock: typeof test.mock }, ...sizes: number[]) {
  t.after(clearPackageCache)
  const [game] = catalog.games, maps = sizes.map((bytes, index) => ({ ...game!.maps[0]!, id: `map-${index}`, bytes }))
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>()
  const file = (bytes: number, fill: number) => {
    const body = new Uint8Array(bytes).fill(fill), resource = { path: '', bytes, digest: digest(body) }
    bodies.set(fileURL(resource.digest), body)
    return resource
  }
  const core = [file(1, 1)], packs = new Map(maps.map(({ id, bytes }, index) => [`/play/big/${id}/package.json`, { core, map: [file(bytes, index + 2)] }]))
  const net: { down: boolean; hold?: () => Promise<void> } = { down: false }
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (net.down) throw new TypeError('Down')
    if (bodies.has(path) && net.hold) await Promise.race([net.hold(), new Promise((_, stop) => init?.signal?.addEventListener('abort', () => stop(init.signal!.reason)))])
    return path === '/cores.json' ? Response.json({ big: core }) : packs.has(path) ? Response.json(packs.get(path)) : new Response(bodies.get(path))
  })
  const big: Catalog = { ...catalog, games: [{ ...game!, id: 'big', maps }] }
  return { lobby: new Lobby(big, () => {}), net }
}

test('whoever downloads more than this browser can keep hears so, and not that everything is here', async t => {
  const { lobby } = open(t, 68_000_000, 68_000_001, 68_000_002)
  await lobby.saveAll('big')
  assert.equal(lobby.state.saving?.full, true)
  await lobby.takeStock()
  assert.ok(lobby.state.kept.big!.maps.length < 3)
  assert.equal(lobby.state.saving?.full, true, 'another look changes nothing')
  await lobby.saveGame('big', 'map-0', false)
  assert.equal(lobby.state.saving as unknown, null, 'one map fits')
  for (const round of [1, 2, 3]) {
    await lobby.takeStock()
    await lobby.saveAll('big')
    await lobby.takeStock()
    assert.equal(lobby.state.saving?.full, true, `the rest pushes out what was here, time ${round}`)
  }
  Object.assign(lobby.state, { room: { phase: 'lobby', match: null, gameId: 'small', mapId: 'map', readyUp: [], downloads: {} }, link: 'online', selfId: 'p0', saving: null })
  const download = lobby.saveAll('big')
  lobby.readyUp(true)
  await download
  assert.equal(lobby.state.saving?.full, true, 'the round that waited does not hide it')
})

test('a download that failed here is no news once the files came another way', async t => {
  const { lobby, net } = open(t, 10, 20)
  net.down = true
  await lobby.saveGame('big', 'map-0', false)
  assert.equal(lobby.state.saving?.state, 'failed')
  net.down = false
  await saveCore('big', new AbortController().signal, undefined, 'map-0')
  await lobby.takeStock()
  assert.equal(lobby.state.saving as unknown, null)
  net.down = true
  await lobby.saveAll('big')
  await lobby.takeStock()
  assert.equal(lobby.state.saving?.state, 'failed', 'the other map is still missing')
})

test('Ready brings the files of the round once, after a download that was there before', async t => {
  const { lobby, net } = open(t, 10, 20, 30)
  const round = (map: number) => ({ phase: 'lobby', match: null, gameId: 'big', mapId: `map-${map}`, readyUp: [], downloads: {} }) as unknown as Room
  const internals = lobby as unknown as { keepSaving(room: Room): void }
  const pick = (map: number) => { Object.assign(lobby.state, { room: round(map), link: 'online', selfId: 'p0' }); internals.keepSaving(round(map)) }
  /** Ready during a download of another map, then something else, and what comes of the map of the round. */
  async function after(meanwhile: () => void, more?: () => Promise<void>) {
    await clearPackageCache()
    Object.assign(lobby.state, { kept: {}, saving: null })
    pick(0)
    let open!: () => void
    const gate = new Promise<void>(done => { open = done })
    net.hold = () => gate
    const download = lobby.saveGame('big', 'map-1', false)
    await new Promise(done => setTimeout(done, 20))
    lobby.readyUp(true)
    meanwhile()
    open()
    await download
    await more?.()
    return lobby.state.saving?.mapId
  }
  assert.equal(await after(() => {}), 'map-0', 'it follows, also before the host confirms that this player is ready')
  assert.equal(await after(() => lobby.readyUp(false)), undefined, 'not ready after all')
  assert.equal(await after(() => lobby.cancelSaving()), undefined, 'a cancelled download starts nothing')
  assert.equal(await after(() => lobby.cancelSaving(), () => lobby.saveGame('big', 'map-2', false)), undefined, 'and neither does the next one')
  assert.equal(await after(() => { pick(2); pick(0) }), undefined, 'another choice asks again')
  assert.equal(await after(() => void lobby.removeFiles('big', 'map-0')), undefined, 'what somebody removes stays away')
  assert.equal(await after(() => void lobby.removeFiles('big', 'map-2')), 'map-0', 'another map has nothing to do with it')
})
