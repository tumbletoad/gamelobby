import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog } from '../../sdk/index'
import { digest } from '../../scripts/site'
import { fileURL, preloadHeader } from '../../shared/package'
import { selectionKey, type Command, type DownloadStatus, type Room } from '../../shared/protocol'
import { clearPackageCache, download, packageInventory, saveCore } from '../../web/packages'
import { catalog } from './fixtures'

const store: Record<string, string> = {}
Object.assign(globalThis, {
  localStorage: { getItem: (key: string) => store[key] ?? null, setItem(key: string, text: string) { store[key] = text }, removeItem(key: string) { delete store[key] } },
  window: { addEventListener() {} }, location: { hash: '', host: 'here', origin: 'http://here', pathname: '/' },
  // A real one would keep this process waiting.
  BroadcastChannel: class { postMessage() {} }
})
const { Lobby, upcoming } = await import('../../web/lobby')

const round = (map: number, more: Partial<Room> = {}) =>
  ({ phase: 'lobby', match: null, gameId: 'big', mapId: `map-${map}`, seats: [], spectators: [], queue: [{ id: `round-${map}` }], readyUp: [], downloads: {}, ...more }) as unknown as Room
/** The party plays this now, and its game runs here unless it still loads. What this device says goes into the room, as the host would do it. */
function seat(lobby: InstanceType<typeof Lobby>, room: Room, sent: Command[] = [], runs = true) {
  const internals = lobby as unknown as { connection: { send(command: Command): void }; confirmed: Room; keepSaving(room: Room): void; prepare(room: Room): void; report(): void }
  internals.connection = { send(command) { sent.push(command); if (command.type === 'download') lobby.state.room!.downloads.p0 = command.status } }
  Object.assign(lobby, { frame: room.match && { matchId: room.match.id } })
  Object.assign(lobby.state, { room, link: 'online', selfId: 'p0', started: runs && room.phase === 'playing' })
  internals.confirmed = room
  internals.keepSaving(room)
  internals.prepare(room)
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
  const net: { down: boolean; asked: string[]; hold?: (bytes: number) => Promise<void>; seen?: (path: string) => void } = { down: false, asked: [] }
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (net.down) throw new TypeError('Down')
    net.seen?.(path)
    if (bodies.has(path) || packs.has(path)) net.asked.push(path)
    if (bodies.has(path) && net.hold) await Promise.race([net.hold(bodies.get(path)!.length), new Promise((_, stop) => init?.signal?.addEventListener('abort', () => stop(init.signal!.reason)))])
    // A host confirms the pace that was asked for.
    const pace = new Headers(init?.headers).get(preloadHeader), headers = pace ? { [preloadHeader]: pace } : undefined
    return path === '/cores.json' ? Response.json({ big: core }) : packs.has(path) ? Response.json(packs.get(path), { headers }) : new Response(bodies.get(path), { headers })
  })
  const big: Catalog = { ...catalog, games: [{ ...game!, id: 'big', maps }] }
  return { lobby: new Lobby(big, () => {}), net, packs, file }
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

test('a download of every map says which one stopped it, unless the game itself never came', async t => {
  const { lobby, net } = open(t, 10, 20)
  net.seen = path => { if (path === '/play/big/map-1/package.json') net.down = true }
  await lobby.saveAll('big')
  assert.deepEqual([lobby.state.saving?.state, lobby.state.saving?.at, lobby.state.saving?.all], ['failed', 'map-1', ['map-0', 'map-1']])
  await lobby.takeStock()
  assert.equal(lobby.state.saving?.at, 'map-1', 'another look keeps its name')
  await lobby.removeFiles('big')
  net.down = true
  await lobby.saveAll('big')
  assert.deepEqual([lobby.state.saving?.state, lobby.state.saving?.at], ['failed', undefined])
})

test('a page that only knows from storage what is here still says which map stopped the rest', async t => {
  const { lobby, net } = open(t, 10, 20, 30)
  await saveCore('big', new AbortController().signal, undefined, 'map-0')
  await lobby.takeStock()
  assert.deepEqual([lobby.state.cores, lobby.state.kept.big?.maps], [[], ['map-0']])
  net.down = true
  await lobby.saveAll('big')
  assert.deepEqual([lobby.state.saving?.at, lobby.state.saving?.all], ['map-1', ['map-1', 'map-2']])
  net.down = false
  await lobby.saveAll('big')
  await lobby.takeStock()
  assert.deepEqual(lobby.state.kept.big?.maps, ['map-0', 'map-1', 'map-2'])
})

test('the game itself, without any map, is enough to say which map stopped the rest', async t => {
  const { lobby, net } = open(t, 10, 20, 30)
  await saveCore('big', new AbortController().signal)
  await lobby.takeStock()
  assert.deepEqual([lobby.state.cores, lobby.state.kept.big?.core, lobby.state.kept.big?.maps], [[], true, []])
  net.down = true
  await lobby.saveAll('big')
  assert.deepEqual([lobby.state.saving?.state, lobby.state.saving?.at], ['failed', 'map-0'])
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
  const untilHeld = async () => {
    // The map request and the check of the cached core run in parallel.
    for (let tries = 0; tries < 100 && (!held.length || lobby.state.saving?.current?.progress !== 0.25); tries++) await settle()
    assert.equal(held.length, 1, 'the next file is waiting')
    assert.equal(lobby.state.saving?.current?.progress, 0.25, 'the core has arrived')
  }
  const next = () => held.shift()!()
  const one = lobby.saveGame('big', 'map-1', false)
  await untilHeld()
  next()
  await one
  await lobby.takeStock()

  // One map is here already, so the last one is third in line and not fourth.
  pick(3)
  const all = lobby.saveAll('big')
  await untilHeld()
  progress(0.25, 3)
  assert.equal(told(), 'missing', 'it waits for its turn')
  vote(lobby, true)
  next()
  await untilHeld()
  progress(1.25, 3)
  assert.equal(told(), 'missing')
  pick(2)
  assert.deepEqual(told(), { percent: 25 }, 'the map on its way')
  pick(0)
  await lobby.takeStock()
  assert.equal(told(), 'ready', 'one that arrived')
  pick(1)
  assert.equal(told(), 'ready', 'one that was here')
  pick(3)
  assert.equal(told(), 'missing')
  vote(lobby, true)
  next()
  await untilHeld()
  progress(2.25, 3)
  assert.deepEqual(told(), { percent: 25 })
  next()
  await all
  await settle()
  assert.equal(told(), 'ready')
  assert.equal(lobby.state.saving, null)
  assert.equal(new Set(net.asked).size, net.asked.length, 'nothing came twice')

  // Cancelled before its turn, nothing of it comes.
  await lobby.clearFiles()
  await lobby.takeStock()
  net.asked.length = 0
  pick(3)
  const stopped = lobby.saveAll('big')
  await untilHeld()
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

test('loading a round can push its successor out of memory', async t => {
  const { lobby, net } = open(t, 68_000_000, 68_000_001, 68_000_002)
  const signal = new AbortController().signal
  await saveCore('big', signal, undefined, 'map-0')
  await saveCore('big', signal, undefined, 'map-1')
  await lobby.takeStock()
  assert.ok(lobby.state.kept.big?.maps.includes('map-0'))
  // Just like a game launch, this writes to the cache outside the lobby's own download.
  await download({ gameId: 'big', mapId: 'map-2' }, signal)
  assert.equal((await packageInventory()).big?.maps.includes('map-0'), false)
  const queued = (n: number) => ({ id: 'q' + n, gameId: 'big', mapId: 'map-' + n, addedById: 'p0', addedBy: 'Ada' })
  const tell = (room: Room, runs = true) => seat(lobby, room, [], runs)
  const play = (id: string, runs = true) => tell(round(2, { phase: 'playing', match: { id } as Room['match'],
    seats: ['p0'], ping: { p0: 12 }, queue: [queued(2), queued(0)] }), runs)
  const back = () => tell(round(0, { seats: ['p0'], queue: [queued(0)] }))
  net.hold = () => new Promise(() => {})
  const stale = lobby.state.kept
  Object.assign(lobby.state, { ready: 'big/map-0' })
  play('long')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(lobby.state.ahead?.mapId, 'map-0', 'recheck without a second room event')
  back()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
  assert.equal(lobby.state.saving?.mapId, 'map-0')
  lobby.cancelSaving()
  await settle()

  // This time the round ends before even the first local lookup comes back.
  Object.assign(lobby.state, { kept: stale, ready: 'big/map-0' })
  play('short')
  back()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
  await lobby.takeStock()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
  assert.equal(lobby.state.saving?.mapId, 'map-0', 'finish at full speed when the inventory comes back')
  lobby.cancelSaving()
  await settle()

  // A late visitor waits beside the round, and the look at their files is over. Then they watch, and loading that view pushes a map out.
  for (const starts of [true, false]) {
    const server = (waiting: string[]) => ({ id: '', places: 8, waiting, watchOnly: [], rotating: true })
    const visit = (watches: boolean, runs: boolean) => tell(round(2, { phase: 'playing', match: { id: 'visit' + starts } as Room['match'], seats: ['p1'], spectators: watches ? ['p0'] : [],
      ping: { p0: 12 }, queue: [queued(2), queued(0)], publicServer: server(watches ? [] : ['p0']) } as Partial<Room>), runs)
    await clearPackageCache()
    net.hold = undefined
    await saveCore('big', signal, undefined, 'map-1')
    await saveCore('big', signal, undefined, 'map-0')
    await lobby.takeStock()
    visit(false, false)
    await settle()
    assert.ok(lobby.state.kept.big?.maps.includes('map-0'))
    assert.equal(lobby.state.ahead?.mapId, undefined, 'the next map is here')
    visit(true, false)
    await saveCore('big', signal, undefined, 'map-1')
    await download({ gameId: 'big', mapId: 'map-2' }, signal)
    net.hold = () => new Promise(() => {})
    assert.equal((await packageInventory()).big?.maps.includes('map-0'), false)
    if (starts) {
      visit(true, true)
      await settle()
      assert.equal(lobby.state.ahead?.mapId, 'map-0', 'the running view looks again')
    }
    back()
    assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
    await lobby.takeStock()
    assert.equal(lobby.state.saving?.mapId, 'map-0')
    lobby.cancelSaving()
    await settle()
  }

  // The same with a map that came while they waited. It arrived, so nothing failed, and it may come again once the view runs.
  {
    const visit = (watches: boolean, runs: boolean) => tell(round(2, { phase: 'playing', match: { id: 'arrived' } as Room['match'], seats: ['p1'], spectators: watches ? ['p0'] : [], ping: { p0: 12 },
      queue: [queued(2), queued(0)], publicServer: { id: '', places: 8, waiting: watches ? [] : ['p0'], watchOnly: [], rotating: true } } as Partial<Room>), runs)
    await clearPackageCache()
    net.hold = undefined
    await lobby.takeStock()
    visit(false, false)
    for (let tries = 0; !lobby.state.kept.big?.maps.includes('map-0') && tries < 100; tries++) await settle()
    assert.ok(lobby.state.kept.big?.maps.includes('map-0'), 'it came while they waited')
    visit(true, false)
    await saveCore('big', signal, undefined, 'map-1')
    await download({ gameId: 'big', mapId: 'map-2' }, signal)
    assert.equal((await packageInventory()).big?.maps.includes('map-0'), false)
    net.hold = () => new Promise(() => {})
    visit(true, true)
    await settle()
    assert.equal(lobby.state.ahead?.mapId, 'map-0', 'it comes again')
    back()
    await lobby.takeStock()
    lobby.cancelSaving()
    await settle()
  }

  // This time it ends while its game still loads here, as for somebody who came late to watch.
  Object.assign(lobby.state, { kept: stale, ready: 'big/map-0' })
  play('late', false)
  back()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
  await lobby.takeStock()
  assert.equal(lobby.state.saving?.mapId, 'map-0', 'also when the game of the round never ran here')
  lobby.cancelSaving()
  await settle()

  // With automatic downloads off the party still needs an accurate answer.
  lobby.remember({ ahead: 0 })
  Object.assign(lobby.state, { kept: stale, ready: 'big/map-0' })
  play('off')
  back()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready', 'never claim a missing map while checking')
  await lobby.takeStock()
  assert.equal(lobby.state.room!.downloads.p0, 'missing')
  assert.equal(lobby.state.saving, null)
  lobby.remember({ ahead: 256 })

  // A late spectator can end up back in the party without a seat or a running frame.
  Object.assign(lobby.state, { kept: stale, ready: 'big/map-0' })
  tell(round(2, { phase: 'playing', match: { id: 'watch' } as Room['match'],
    spectators: ['p0'], ping: { p0: 12 }, queue: [queued(2), queued(0)] }), false)
  tell(round(0, { queue: [queued(0)] }))
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready', 'the spectator left before the current map finished loading')
  await lobby.takeStock()
  assert.equal(lobby.state.room!.downloads.p0, 'missing')
  assert.equal(lobby.state.saving, null)

  // Someone who stops watching and returns can load the same game a second time.
  const same = round(2, { phase: 'playing', match: { id: 'again' } as Room['match'],
    spectators: ['p0'], ping: { p0: 12 }, queue: [queued(2), queued(0)] })
  tell(same)
  await lobby.takeStock()
  tell({ ...same, spectators: [] }, false)
  Object.assign(lobby.state, { kept: stale, ready: 'big/map-0' })
  tell(same, false)
  tell(same)
  tell(round(0, { queue: [queued(0)] }))
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready', 'returning to watch can displace a saved map again')
  await lobby.takeStock()
  assert.equal(lobby.state.room!.downloads.p0, 'missing')
})

test('changing the queue after one file evicts a previously preloaded map brings it back', async t => {
  const { lobby, net, file, packs } = open(t, 99_999_999, 99_999_999, 2)
  packs.get('/play/big/map-2/package.json')!.map.push({ ...file(3, 5), path: 'last' })
  const tell = (playing: boolean, ...maps: number[]) => {
    const queue = maps.map(n => ({ id: 'q' + n, gameId: 'big', mapId: 'map-' + n, addedById: 'p0', addedBy: 'Ada' }))
    const room = round(maps[0]!, { phase: playing ? 'playing' : 'lobby', match: playing ? { id: 'one' } as Room['match'] : null,
      seats: ['p0'], ping: { p0: 12 }, queue })
    seat(lobby, room)
  }
  tell(true, 1, 0)
  for (let tries = 0; lobby.state.ahead && tries < 200; tries++) await settle()
  await saveCore('big', new AbortController().signal, undefined, 'map-1')
  await lobby.takeStock()
  assert.ok(lobby.state.kept.big?.maps.includes('map-0'))
  let arrived = false
  net.hold = async bytes => {
    if (bytes === 3) arrived = true
    if (bytes !== 2) await new Promise(() => {})
  }
  // The core and the first two maps leave one byte free. Just the first file of map 2 pushes map 0 out.
  tell(true, 1, 2, 0)
  for (let tries = 0; !arrived && tries < 100; tries++) await settle()
  assert.ok(arrived)
  assert.equal((await packageInventory()).big?.maps.includes('map-0'), false)
  tell(true, 1, 0)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(lobby.state.ahead?.mapId, 'map-0', 'recheck when replacing the partial download')
  tell(false, 0)
  await lobby.takeStock()
  assert.notEqual(lobby.state.room!.downloads.p0, 'ready')
  assert.equal(lobby.state.saving?.mapId, 'map-0')
  lobby.cancelSaving()
  await settle()
})

test('the next round of the queue downloads behind the one that runs, and lets go in time', async t => {
  const { lobby, net } = open(t, 10, 20, 30), sent: string[] = []
  const queue = (...maps: number[]) => maps.map(map => ({ id: `q${map}`, gameId: 'big', mapId: `map-${map}`, addedById: 'p0', addedBy: 'Ada' }))
  const room = (phase: string, match: string | null, maps: number[], ping: number | null, seats = ['p0']) =>
    ({ phase, match: match && { id: match }, gameId: 'big', mapId: `map-${maps[0]}`, queue: queue(...maps), ping: { p0: ping }, seats, spectators: [], sittingOut: [], readyUp: [], downloads: {} }) as unknown as Room
  const internals = lobby as unknown as { confirmed: Room; prepare(room: Room | null): void; keepSaving(room: Room): void; windows: { onmessage(event: { data: string }): void } }
  const settle = () => new Promise(done => setTimeout(done, 30))
  let runs = true
  const tell = async (now: Room) => {
    Object.assign(lobby.state, { room: now, link: 'online', selfId: 'p0' })
    internals.confirmed = now
    // Only who plays or watches has the game open.
    const opens = runs && now.phase === 'playing' && [...now.seats, ...now.spectators].includes('p0')
    Object.assign(lobby, { frame: opens ? { matchId: now.match!.id } : undefined })
    lobby.state.started = opens
    internals.keepSaving(now)
    internals.prepare(now)
    await settle()
  }
  const play = (match: string, maps = [0, 1], ping: number | null = 15) => tell(room('playing', match, maps, ping))
  const ahead = () => lobby.state.ahead?.mapId, saving = () => lobby.state.saving?.mapId
  const back = async (...maps: number[]) => { await tell(room('lobby', null, maps, 15)); return [ahead(), saving()] }
  /** Leaves the party with an empty device, on a line that does not move. */
  const over = async () => {
    lobby.cancelSaving()
    internals.prepare(null)
    await settle()
    await clearPackageCache()
    Object.assign(lobby.state, { kept: {}, saving: null })
    net.down = false
    net.hold = () => new Promise(() => {})
  }
  net.hold = () => new Promise(() => {})
  net.seen = path => sent.push(path)

  await tell(room('playing', 'aside', [0, 1], 15, []))
  assert.deepEqual([ahead(), sent.length], [undefined, 0], 'sitting out uses no bandwidth for the next game')
  await tell(room('lobby', null, [1], 15, []))
  assert.deepEqual([saving(), sent.length], [undefined, 0], 'returning to the party does not start it either')
  await over()

  await tell(room('lobby', null, [0, 1], 30))
  await tell(room('loading', 'busy', [0, 1], 250))
  await play('busy', [0, 1], 250)
  assert.deepEqual([ahead(), sent.length, lobby.preloadPaused], [undefined, 0, true], 'the launch already raised ping before play')
  await play('busy', [0, 2], 30)
  assert.equal(ahead(), undefined, 'a paused round stays free')
  await over()
  await play('far', [0, 1], 250)
  assert.equal(ahead(), 'map-1', 'a new party has its own baseline')
  await play('far', [0, 1], 30)
  await play('far', [0, 1], 90)
  assert.ok(lobby.preloadPaused, 'a lower ping during play improves the baseline')
  await over()
  sent.length = 0

  await play('one', [0, 1], null)
  assert.deepEqual([ahead(), sent.length], [undefined, 0], 'without a ping nobody would know what it does to the round')
  runs = false
  await play('one')
  assert.deepEqual([ahead(), sent.length], [undefined, 0], 'the game of this round still loads here')
  runs = true
  await play('one')
  assert.equal(ahead(), 'map-1')
  await play('one', [0, 1], 75)
  assert.equal(ahead(), undefined, 'the ping rose')
  assert.ok(lobby.preloadPaused)
  const before = sent.length
  await play('one', [0, 2])
  lobby.remember({ ahead: 128 })
  await settle()
  assert.deepEqual([ahead(), sent.length], [undefined, before], 'neither another choice nor another speed starts it again in this round')
  assert.deepEqual(await back(2), [undefined, 'map-2'], 'the lobby brings it at full speed')
  assert.equal(lobby.preloadPaused, false)
  await tell(room('loading', 'next', [2, 1], 15, []))
  assert.equal(saving(), undefined, 'a round without this player needs the line')
  await over()
  await play('missed')
  await back(1)
  await tell(room('playing', 'next', [1], 15, []))
  assert.equal(saving(), undefined, 'also for somebody who was away when it began')
  await over()

  await play('changed')
  await back(1)
  assert.equal(saving(), 'map-1')
  await tell(room('lobby', null, [1], 15, []))
  assert.equal(saving(), undefined, 'sitting out stops an automatic download already in progress')
  await over()

  await play('press')
  await back(1)
  lobby.cancelSaving()
  await settle()
  void lobby.saveGame('big', 'map-1')
  await tell(room('loading', 'next', [1, 2], 15, []))
  assert.equal(saving(), 'map-1', 'what the player pressed for goes on')
  await over()

  await play('two')
  lobby.remember({ ahead: 0 })
  assert.equal(ahead(), undefined, 'switched off')
  assert.deepEqual(await back(1), [undefined, undefined], 'off also holds in the lobby')
  lobby.remember({ ahead: 256 })
  await over()

  // An open server that plays one map comes back to it. Whoever plays has it, and a late visitor does not.
  for (const waiting of [[], ['p0']]) {
    await tell({ ...room('playing', 'again', [1], 15, waiting.length ? ['p1'] : ['p0']), publicServer: { id: '', places: 8, waiting, watchOnly: [], rotating: false } } as Room)
    assert.equal(ahead(), waiting.length ? 'map-1' : undefined, 'a rotation of one map')
    assert.equal(upcoming(lobby.state.room!, 'p0')?.mapId, waiting.length ? 'map-1' : undefined, 'Settings names that map')
  }
  await over()

  for (const arrived of [false, true]) {
    if (arrived) net.hold = undefined
    await play('three')
    for (let tries = 0; arrived && !lobby.state.kept.big && tries < 100; tries++) await settle()
    if (arrived) assert.deepEqual(lobby.state.kept.big?.maps, ['map-1'])
    else assert.equal(ahead(), 'map-1')
    if (arrived) await lobby.removeFiles('big', 'map-1')
    else internals.windows.onmessage({ data: '*' })
    await settle()
    net.hold = () => new Promise(() => {})
    lobby.remember({ ahead: arrived ? 256 : 128 })
    await play('three')
    assert.equal(ahead(), undefined, 'what somebody removed stays away')
    assert.deepEqual(await back(1), [undefined, undefined], 'also in the lobby')
    await over()
  }

  await play('four')
  internals.windows.onmessage({ data: 'big/map-1' })
  await play('four', [0, 2])
  assert.equal(ahead(), 'map-2', 'another choice has nothing to do with it')
  assert.deepEqual(await back(2), [undefined, 'map-2'])
  await over()

  const library = lobby.saveGame('big', 'map-2', false)
  await play('five')
  assert.equal(ahead(), undefined, 'a download from the library goes first')
  lobby.cancelSaving()
  await library
  await settle()
  assert.equal(ahead(), 'map-1', 'and then this one gets its turn, also when nothing happens in the room')
  await over()

  net.down = true
  await play('six')
  for (let tries = 0; ahead() && tries < 100; tries++) await settle()
  net.down = false
  await play('six')
  assert.equal(ahead(), undefined, 'one that failed waits for the lobby')
  assert.deepEqual(await back(1), [undefined, 'map-1'])
  await over()

  await play('seven')
  Object.assign(lobby.state, { link: 'reconnecting' })
  internals.prepare(internals.confirmed)
  await play('seven')
  assert.equal(ahead(), undefined, 'the connection broke')
  assert.deepEqual(await back(1), [undefined, 'map-1'])
  await over()
})
