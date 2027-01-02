import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listenDirectory } from '../../relay/directory/service'
import { catalog as sample } from '../rooms/support'
import { anyServer, choose } from '../../web/servers'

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
  await lobby.findServers('other')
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
