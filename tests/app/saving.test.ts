import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog } from '../../sdk/index'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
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
  const net = { down: false }
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (net.down) throw new TypeError('Down')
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
