import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog } from '../../sdk/index'
import { digest } from '../../scripts/site'
import { fileURL } from '../../shared/package'
import { selectionKey, type Command, type DownloadStatus, type Room } from '../../shared/protocol'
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

const round = (map: number, more: Partial<Room> = {}) =>
  ({ phase: 'lobby', match: null, gameId: 'big', mapId: `map-${map}`, seats: [], queue: [{ id: `round-${map}` }], readyUp: [], downloads: {}, ...more }) as unknown as Room
/** The party plays this now. What this device says goes into the room, as the host would do it. */
function seat(lobby: InstanceType<typeof Lobby>, room: Room, sent: Command[] = []) {
  const internals = lobby as unknown as { connection: { send(command: Command): void }; keepSaving(room: Room): void; report(): void }
  internals.connection = { send(command) { sent.push(command); if (command.type === 'download') lobby.state.room!.downloads.p0 = command.status } }
  Object.assign(lobby.state, { room, link: 'online', selfId: 'p0' })
  internals.keepSaving(room)
  internals.report()
}
/** Ready, pressed for what the party plays now. */
const vote = (lobby: InstanceType<typeof Lobby>, ready: boolean) => lobby.readyUp(ready, selectionKey(lobby.state.room!, { type: 'ready-up', ready }))
const settle = () => new Promise(done => setTimeout(done, 20))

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
  const net: { down: boolean; asked: string[]; hold?: (bytes: number) => Promise<void> } = { down: false, asked: [] }
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (net.down) throw new TypeError('Down')
    if (bodies.has(path) || packs.has(path)) net.asked.push(path)
    if (bodies.has(path) && net.hold) await Promise.race([net.hold(bodies.get(path)!.length), new Promise((_, stop) => init?.signal?.addEventListener('abort', () => stop(init.signal!.reason)))])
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
  Object.assign(lobby.state, { room: { phase: 'lobby', match: null, gameId: 'small', mapId: 'map', queue: [], readyUp: [], downloads: {} }, link: 'online', selfId: 'p0', saving: null })
  const download = lobby.saveAll('big')
  vote(lobby, true)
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
  const pick = (map: number) => seat(lobby, round(map))
  /** Ready during a download of another map, then something else, and what comes of the map of the round. */
  async function after(meanwhile: () => void, more?: () => Promise<void>) {
    await clearPackageCache()
    Object.assign(lobby.state, { kept: {}, saving: null })
    pick(0)
    let open!: () => void
    const gate = new Promise<void>(done => { open = done })
    net.hold = () => gate
    const download = lobby.saveGame('big', 'map-1', false)
    await settle()
    vote(lobby, true)
    meanwhile()
    open()
    await download
    await more?.()
    return lobby.state.saving?.mapId
  }
  assert.equal(await after(() => {}), 'map-0', 'it follows, also before the host confirms that this player is ready')
  assert.equal(await after(() => vote(lobby, false)), undefined, 'not ready after all')
  assert.equal(await after(() => lobby.cancelSaving()), undefined, 'a cancelled download starts nothing')
  assert.equal(await after(() => lobby.cancelSaving(), () => lobby.saveGame('big', 'map-2', false)), undefined, 'and neither does the next one')
  assert.equal(await after(() => { pick(2); pick(0) }), undefined, 'another choice asks again')
  assert.equal(await after(() => void lobby.removeFiles('big', 'map-0')), undefined, 'what somebody removes stays away')
  assert.equal(await after(() => void lobby.removeFiles('big', 'map-2')), 'map-0', 'another map has nothing to do with it')
})

test('the party hears how far its own map is, and the library how far they all are', async t => {
  const { lobby, net } = open(t, 3, 3, 3, 3)
  const held: (() => void)[] = [], sent: Command[] = []
  // The game itself is one byte of every four, so a map that is on its way stops at a quarter.
  net.hold = bytes => bytes === 1 ? Promise.resolve() : new Promise(done => { held.push(done) })
  const pick = (map: number) => seat(lobby, round(map), sent), told = () => lobby.state.room!.downloads.p0
  const progress = (done: number, of: number) => assert.equal(lobby.state.saving?.progress, done / of)
  const next = async () => { held.shift()!(); await settle() }
  const one = lobby.saveGame('big', 'map-1', false)
  await settle()
  await next()
  await one

  // One map is here already, so the last one is third in line and not fourth.
  pick(3)
  const all = lobby.saveAll('big')
  await settle()
  progress(0.25, 3)
  assert.equal(told(), 'missing', 'it waits for its turn')
  vote(lobby, true)
  await next()
  progress(1.25, 3)
  assert.equal(told(), 'missing')
  pick(2)
  assert.deepEqual(told(), { percent: 25 }, 'the map on its way')
  pick(0)
  await settle()
  assert.equal(told(), 'ready', 'one that arrived')
  pick(1)
  assert.equal(told(), 'ready', 'one that was here')
  pick(3)
  assert.equal(told(), 'missing')
  vote(lobby, true)
  await next()
  progress(2.25, 3)
  assert.deepEqual(told(), { percent: 25 })
  await next()
  await all
  await settle()
  assert.equal(told(), 'ready')
  assert.equal(lobby.state.saving, null)
  assert.equal(new Set(net.asked).size, net.asked.length, 'nothing came twice')

  // Cancelled before its turn, nothing of it comes.
  await lobby.clearFiles()
  await settle()
  net.asked.length = 0
  pick(3)
  const stopped = lobby.saveAll('big')
  await settle()
  vote(lobby, true)
  lobby.cancelSaving()
  await stopped
  await settle()
  assert.equal(told(), 'missing')
  assert.ok(!net.asked.some(path => path.includes('map-3')))

  // The first of them is ready once it arrived, and nothing takes that back.
  pick(0)
  sent.length = 0
  net.hold = undefined
  await lobby.saveAll('big')
  await settle()
  const said = sent.flatMap(command => command.type === 'download' ? [command.status] : []), arrived = said.indexOf('ready')
  assert.ok(arrived >= 0)
  assert.deepEqual(said.slice(arrived), ['ready'] satisfies DownloadStatus[])
})

test('Ready for another round or mode says nothing and brings nothing', t => {
  const { lobby } = open(t, 10, 20)
  const sent: Command[] = []
  seat(lobby, round(0), sent)
  const stale = selectionKey(round(0), { type: 'ready-up', ready: true })
  for (const now of [round(1), round(0, { modePreference: 'pairs' })]) {
    seat(lobby, now, sent)
    lobby.readyUp(true, stale)
    assert.ok(!sent.some(({ type }) => type === 'ready-up'))
    assert.equal(lobby.state.saving, null)
  }
  seat(lobby, round(0), sent)
  lobby.readyUp(true, stale)
  assert.deepEqual(sent.find(({ type }) => type === 'ready-up'), { type: 'ready-up', ready: true, expected: stale })
  assert.equal(lobby.state.saving?.mapId, 'map-0')
  lobby.cancelSaving()
})
