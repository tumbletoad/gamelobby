import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { listenDirectory } from '../../relay/directory/service'
import { createDirectoryReader } from '../../server/directory'
import { catalog as sample } from '../rooms/support'
import type { Proposal } from '../../shared/proposal'
import type { Room } from '../../shared/protocol'
import { anyServer, choose, visitCrowd, visitNeeds } from '../../web/servers'

const store: Record<string, string> = {}
Object.assign(globalThis, {
  localStorage: { getItem: (key: string) => store[key] ?? null, setItem(key: string, text: string) { store[key] = text }, removeItem(key: string) { delete store[key] } },
  window: { addEventListener() {} }, location: { hash: '', host: 'here', origin: 'http://here', pathname: '/' },
  // A real one would keep this process waiting.
  BroadcastChannel: class { postMessage() {} }
})
const { Lobby } = await import('../../web/lobby')
const catalog = { ...sample, revision: 'a'.repeat(64), games: sample.games.map(game => ({ ...game, version: '1.2.3' })) }

test('a temporary outage keeps the last list but an incompatible or unreadable reply clears it', async t => {
  const service = await listenDirectory({ catalog, approve: () => undefined })
  t.after(service.close)
  // The browser reads the list from its own lobby. Only the access page opens on the operator port.
  const requests: string[] = []
  const read = createDirectoryReader({ catalog, origin: service.origin })
  const site = createServer((req, res) => {
    requests.push(req.url!)
    void read(req, res)
  }).listen(0, '127.0.0.1')
  t.after(() => new Promise<void>(resolve => site.close(() => resolve())))
  await once(site, 'listening')
  const address = site.address()
  assert(address && typeof address === 'object')
  const previous = location
  Object.assign(globalThis, { location: new URL('http://127.0.0.1:' + address.port) })
  t.after(() => { Object.assign(globalThis, { location: previous }) })
  const lobby = new Lobby(catalog, () => {}, undefined, false, service.origin)
  const server = { gameId: 'example', mapId: 'solo', version: '1.2.3', players: 2, places: 8, space: 59, spectators: 3, password: true, accountsOnly: false }
  const lease = service.open(new AbortController().signal, { public: true, revision: catalog.revision, server })!
  const names = () => lobby.state.servers!.list?.map(({ id }) => id)

  lobby.favor('other', true)
  lobby.showServers()
  assert.deepEqual([lobby.state.page, lobby.state.servers!.gameId, lobby.state.servers!.looking], ['servers', 'other', true])
  // The first question is still on its way, and its answer comes too late to matter.
  await lobby.findServers('example')
  assert.deepEqual([names(), lobby.state.servers!.looking, lobby.state.servers!.problem], [[lease.id], false, ''])
  assert(requests.includes('/servers?gameId=example'), 'the lobby must read the listing on behalf of the page')
  lobby.filterServers({ ...anyServer, open: true, modeId: 'pairs' })

  for (const [status, reason] of [[409, 'incompatible'], [200, 'invalid']] as const) {
    const failed = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
    await lobby.findServers('example')
    assert.deepEqual([names(), lobby.state.servers!.problem], [undefined, reason])
    assert.equal(lobby.state.servers!.filters.modeId, 'pairs')
    failed.mock.restore()
    await lobby.findServers('example')
    assert.deepEqual([names(), lobby.state.servers!.problem], [[lease.id], ''])
  }

  await service.close()
  await lobby.findServers('example')
  assert.deepEqual([names(), lobby.state.servers!.looking, lobby.state.servers!.problem], [[lease.id], false, 'unreachable'])
  const retry = lobby.findServers('example')
  assert.deepEqual([names(), lobby.state.servers!.looking, lobby.state.servers!.problem], [[lease.id], true, 'unreachable'], 'the last list is still stale while retrying')
  const change = lobby.findServers('other')
  assert.deepEqual([names(), lobby.state.servers!.problem], [undefined, ''], 'no stale warning for a new game')
  await Promise.all([retry, change])
  assert.deepEqual([names(), lobby.state.servers!.filters], [undefined, { ...anyServer, open: true }], 'another game has its own servers and modes')
})

test('a page without a list of servers does not speak of them', () => {
  assert.equal(new Lobby(catalog, () => {}).state.servers, null)
})

test('where the whole party fits comes first', () => {
  const server = (id: string, players: number, more = {}) => ({ id, name: id, gameId: 'g', mapId: 'm', version: '1', players, places: 8, space: 63 - players, spectators: 0, password: false, accountsOnly: false, ...more })
  const list = [server('full', 8), server('busy', 6), server('calm', 1), server('locked', 5, { password: true }), server('known', 4, { accountsOnly: true, modeId: 'pairs' })]
  const ids = (wanted = {}, party = 1) => choose(list, { ...anyServer, ...wanted }, party).map(({ id }) => id)
  assert.deepEqual(ids(), ['busy', 'locked', 'known', 'calm', 'full'])
  assert.deepEqual(ids({}, 3), ['locked', 'known', 'calm', 'full', 'busy'])
  assert.deepEqual(ids({ room: true }, 3), ['locked', 'known', 'calm'])
  assert.deepEqual(ids({ open: true, anyone: true }), ['busy', 'calm', 'full'])
  assert.deepEqual(ids({ modeId: 'pairs' }), ['known'])
})

test('a server with places and no space for more people is full', () => {
  const server = (space: number) => ({ id: String(space), name: '', gameId: 'g', mapId: 'm', version: '1', players: 1, places: 8, space, spectators: 0, password: false, accountsOnly: false })
  const list = [server(0), server(2), server(7), server(63)]
  const ids = (party: number) => choose(list, { ...anyServer, room: true }, party).map(({ id }) => id)
  assert.deepEqual([ids(1), ids(3), ids(7), ids(8)], [['2', '63', '7'], ['63', '7'], ['63', '7'], []])
})

test('the party hears what still keeps it from visiting a server', () => {
  const players = ['Morgan', 'River', 'Kit', 'Oosterhuis-V.'].map((name, n) => ({ id: `p${n}`, name })) as Room['players']
  const ask = <Said>(say: (room: Pick<Room, 'players'>, proposal: Proposal) => Said) => (answers: Proposal['answers'], taken = 4, space = 63 - taken) => say({ players }, { id: '', server: { places: 8, players: taken, space } as Proposal['server'], expiresAt: 0, answers })
  const needs = ask((room, proposal) => visitNeeds(room, proposal, 'p0')), crowd = ask(visitCrowd)
  const go = { choice: 'play', access: 'approved' } as const, pass = { choice: 'pass' } as const, watch = { choice: 'watch', access: 'approved' } as const
  assert.equal(needs({}), 'Waiting for you, River and 2 more.')
  assert.equal(needs({ p0: go, p1: { choice: 'watch', access: 'needed' }, p2: pass }), 'Waiting for River and Oosterhuis-V.')
  assert.equal(needs({ p0: pass, p1: pass, p2: pass, p3: pass }), 'Nobody goes along.')
  // The list can be a while old. The server itself decides who fits, so this keeps nobody from going.
  const two = { p0: go, p1: go, p2: pass, p3: pass }
  assert.deepEqual([needs(two), crowd(two)], ['', ''])
  assert.deepEqual([needs(two, 7), crowd(two, 7)], ['', '2 want to play, and 1 place was free.'])
  assert.equal(crowd({ p0: go, p1: go }, 8), '2 want to play, and 0 places were free.', 'also while others still choose')
  assert.equal(crowd(two, 4, 1), '2 want to play, and 1 place was free.', 'whoever only watches takes up space too')
  assert.equal(crowd({ p0: go, p1: watch, p2: watch, p3: pass }, 4, 2), '3 want to go, and the server had room for 2.')
})
