import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { listenAccounts } from '../../relay/accounts/http'
import { accountPath, reviewedBy, settingsBytes, settingsPath, settingsReply, type SyncCatalog } from '../../shared/accounts'
import { accountClient } from '../../web/network/accounts'
import { definition } from '../packages/fixture'

const game = definition()
game.localSettings.push({ id: 'graphics', kind: 'toggle', label: 'Graphics', default: false })
const sync: SyncCatalog = {
  games: [game, definition('orbit')],
  fields: { signal: { player: ['badge'], local: ['tap', 'volume'] }, orbit: { local: ['tap'] } }
}
const reduced: SyncCatalog = { games: [game], fields: { signal: { local: ['tap'] } } }
const reviewed = { signal: { player: ['badge'], local: ['tap', 'volume'] }, orbit: { local: ['tap'] } }, fewer = { signal: { local: ['tap'] } }
const initial = { type: 'settings', reviewed, version: 0, preferences: {} }
const overrides = {
  signal: { player: { badge: 'mint' }, local: { tap: 'KeyJ', volume: 0.3 } },
  orbit: { local: { tap: 'KeyO' } }
}

async function setup(t: TestContext, policy: SyncCatalog | null = sync, file?: { path: string; key: Uint8Array }) {
  let now = 0
  let code = ''
  const server = await listenAccounts({
    clock: () => now, deliver: async message => { code = message.code }, sync: policy ?? undefined, file
  })
  let closed = false
  async function close() {
    if (!closed) await server.close()
    closed = true
  }
  t.after(close)
  async function login(name = 'one', clientCatalog = sync) {
    now += 60_000
    const pending = await accountClient(server.origin, clientCatalog).request(name + '@example.invalid')
    assert(pending.type === 'pending')
    const session = await pending.verify(code)
    assert(session.type === 'session')
    return session
  }
  async function post(body: unknown, token?: string, path = settingsPath) {
    const headers = new Headers({ Origin: server.origin, 'Content-Type': 'application/json' })
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const response = await fetch(server.origin + path, { method: 'POST', headers, body: JSON.stringify(body) })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  async function rawToken() {
    const { challenge } = await post({ type: 'request', email: 'raw@example.invalid' }, undefined, accountPath)
    const reply = await post({ type: 'verify', challenge, code }, undefined, accountPath)
    assert(reply.type === 'session')
    return reply.token as string
  }
  return { login, post, rawToken, close, advance(ms: number) { now += ms } }
}

test('only explicit sync enables reads and writes, unavailable service leaves the caller in control', async t => {
  const disabled = await setup(t, null)
  const account = await disabled.login()
  assert.equal((await account.readSettings()).type, 'invalid')
  assert.equal((await account.updateSettings(0, { theme: 'dark' })).type, 'invalid')
  const s = await setup(t)
  const device = await s.login()
  assert.deepEqual(await device.readSettings(), initial)
  await s.close()
  assert.equal((await device.readSettings()).type, 'offline')
  assert.equal((await device.updateSettings(0, { theme: 'dark' })).type, 'offline')
  assert.equal((await device.eraseSettings(0)).type, 'offline')
})

test('different catalogs share sparse changes without overwriting hidden fields or another account', async t => {
  const s = await setup(t)
  const full = await s.login()
  const small = await s.login('one', reduced)
  const other = await s.login('two')
  assert.deepEqual(await full.updateSettings(0, { theme: 'dark', games: overrides }),
    { type: 'settings', reviewed, version: 1, preferences: { theme: 'dark', games: overrides } })
  assert.deepEqual(await small.readSettings(), {
    type: 'settings', reviewed, version: 1, preferences: { theme: 'dark', games: { signal: { local: { tap: 'KeyJ' } } } }
  })
  assert.equal((await small.updateSettings(1, { games: overrides })).type, 'invalid')
  assert.deepEqual(await small.updateSettings(1, { theme: null, games: { signal: { local: { tap: null } } } }),
    { type: 'settings', reviewed, version: 2, preferences: {} })
  assert.deepEqual(await full.readSettings(), {
    type: 'settings', reviewed, version: 2, preferences: { games: {
      signal: { player: { badge: 'mint' }, local: { volume: 0.3 } }, orbit: overrides.orbit
    } }
  })
  assert.deepEqual(await other.readSettings(), initial)
  assert.equal((await other.eraseSettings(2)).type, 'conflict')
  assert.equal((await small.revoke()).type, 'revoked')
  assert.equal((await small.readSettings()).type, 'invalid')
  assert.equal((await full.readSettings()).type, 'settings')
})

test('what an account can hold stays readable for a catalog that knows none of its values', async t => {
  const ids = Array.from({ length: 96 }, (_, n) => 'f' + n)
  const catalog = (min: number): SyncCatalog => {
    const games = Array.from({ length: 24 }, (_, n) => ({ ...definition('g' + n), playerSettings: [],
      localSettings: ids.map(id => ({ id, kind: 'number' as const, label: id, min, max: min + 9, step: 1, default: min + 1 })) }))
    return { games, fields: Object.fromEntries(games.map(({ id }) => [id, { local: ids }])) }
  }
  const dir = mkdtempSync('tests/accounts/full-'), file = { path: dir + '/accounts.sqlite', key: randomBytes(32) }
  const old = await setup(t, catalog(0), file), before = await old.login('one', catalog(0))
  let version = 0
  for (let n = 0; n < 24; n++) {
    const { type } = await before.updateSettings(version, { games: { ['g' + n]: { local: Object.fromEntries(ids.map(id => [id, 0])) } } })
    if (type !== 'settings') break
    version++
  }
  assert(version > 5 && version < 24, `the account is full after ${version} games`)
  await old.close()
  const s = await setup(t, catalog(100), file), after = await s.login('one', catalog(100))
  // Each service closes the file first.
  t.after(() => rmSync(dir, { recursive: true }))
  const found = await after.readSettings()
  assert(found.type === 'settings')
  assert.deepEqual(Object.keys(found.preferences.games!).length, version)
  assert(Object.values(found.preferences.games!).every(({ local }) => Object.values(local!).every(value => value === null)))
  assert.equal((await after.updateSettings(version, { theme: 'dark' })).type, 'settings')
})

test('exactly one racing update wins and erase blocks stale updates and deletes', async t => {
  const s = await setup(t)
  const a = await s.login()
  const b = await s.login()
  const replies = await Promise.all([a.updateSettings(0, { theme: 'light' }), b.updateSettings(0, { theme: 'dark' })])
  assert.deepEqual(replies.map(r => r.type).sort(), ['conflict', 'settings'])
  assert.deepEqual(await b.readSettings(), replies.find(r => r.type === 'settings'))
  assert.equal((await a.eraseSettings(0)).type, 'conflict')
  assert.deepEqual(await b.eraseSettings(1), { ...initial, version: 2 })
  for (const version of [0, 1]) {
    assert.equal((await a.updateSettings(version, { theme: 'system' })).type, 'conflict')
    assert.equal((await a.eraseSettings(version)).type, 'conflict')
  }
  assert.deepEqual(await a.readSettings(), { ...initial, version: 2 })
})

test('favorites keep the newest last, including entries unknown to the second device', async t => {
  const s = await setup(t)
  const full = await s.login()
  const small = await s.login('one', reduced)
  const favorites = ['signal', 'orbit']
  assert.deepEqual(await full.updateSettings(0, { favorites: { add: favorites } }),
    { type: 'settings', reviewed, version: 1, preferences: { favorites } })
  assert.deepEqual(await small.readSettings(), { type: 'settings', reviewed, version: 1, preferences: { favorites: ['signal'] } })
  assert.equal((await small.updateSettings(1, { favorites: { remove: ['orbit'] } })).type, 'invalid')
  assert.deepEqual(await small.updateSettings(1, { favorites: { remove: ['signal'] } }),
    { type: 'settings', reviewed, version: 2, preferences: { favorites: [] } })
  assert.equal((await small.updateSettings(2, { favorites: { add: ['signal'] } })).type, 'settings')
  assert.deepEqual(await full.readSettings(), { type: 'settings', reviewed, version: 3, preferences: { favorites: ['orbit', 'signal'] } })
})

test('a restart preserves settings, hidden overrides and the version after erase', async t => {
  const dir = mkdtempSync('tests/accounts/sync-')
  const file = { key: randomBytes(32), path: dir + '/accounts.sqlite' }
  let running: Awaited<ReturnType<typeof setup>> | undefined
  async function restart(catalog: SyncCatalog) {
    await running?.close()
    running = await setup(t, catalog, file)
    return running.login()
  }
  try {
    const first = await restart(sync)
    assert.equal((await first.updateSettings(0, { games: overrides })).type, 'settings')
    const small = await restart(reduced)
    assert.deepEqual(await small.updateSettings(1, { theme: 'dark' }), {
      type: 'settings', reviewed: fewer, version: 2, preferences: { theme: 'dark', games: { signal: { local: { tap: 'KeyJ' } } } }
    })
    const full = await restart(sync)
    assert.deepEqual(await full.readSettings(), {
      type: 'settings', reviewed, version: 2, preferences: { theme: 'dark', games: overrides }
    })
    const erase = await restart(reduced)
    assert.deepEqual(await erase.eraseSettings(2), { ...initial, reviewed: fewer, version: 3 })
    const last = await restart(sync)
    assert.deepEqual(await last.readSettings(), { ...initial, version: 3 })
    assert.equal((await last.updateSettings(2, { games: overrides })).type, 'conflict')
  } finally {
    await running?.close()
    rmSync(dir, { recursive: true })
  }
})

test('the byte budget applies to the combined document even when each patch fits', async t => {
  const keys = Array.from({ length: 96 }, (_, i) => 'action' + i + 'x'.repeat(39))
  const games = ['one', 'two', 'three'].map(id => ({
    id, playerSettings: [],
    localSettings: keys.map(id => ({ id, kind: 'key' as const, label: id, default: 'Space' }))
  }))
  const catalog = { games, fields: Object.fromEntries(games.map(game => [game.id, { local: keys }])) }
  const s = await setup(t, catalog)
  const device = await s.login('one', catalog)
  const local = Object.fromEntries(keys.map(id => [id, 'KeyA']))
  const patch = (id: string) => ({ games: { [id]: { local } } })
  assert.equal((await device.updateSettings(0, patch('one'))).type, 'settings')
  const second = await device.updateSettings(1, patch('two'))
  assert.equal(second.type, 'settings')
  assert.equal((await device.updateSettings(2, patch('three'))).type, 'invalid')
  assert.deepEqual(await device.readSettings(), second)
})

test('raw HTTP requires an active bearer and never accepts a caller-selected identity', async t => {
  const s = await setup(t)
  const token = await s.rawToken()
  for (const body of [{ type: 'read' }, { type: 'update', version: 0, changes: { theme: 'light' } }, { type: 'erase', version: 0 }]) {
    assert.equal((await s.post(body)).type, 'invalid')
    assert.equal((await s.post(body, 'a'.repeat(64))).type, 'invalid')
    assert.equal((await s.post({ ...body, accountId: 'b'.repeat(64) }, token)).type, 'invalid')
  }
  assert.deepEqual(await s.post({ type: 'read' }, token), initial)
  assert.equal((await s.post({ type: 'revoke' }, token, accountPath)).type, 'revoked')
  assert.equal((await s.post({ type: 'read' }, token)).type, 'invalid')
  assert.equal((await s.post({ type: 'update', version: 0, changes: { theme: 'light' } }, token)).type, 'invalid')
  const session = await s.login()
  s.advance(8 * 60 * 60 * 1000)
  assert.equal((await session.eraseSettings(0)).type, 'invalid')
})

test('server rejects malformed patches, unrelated data and unsupported manifest fields atomically', async t => {
  const s = await setup(t)
  const token = await s.rawToken()
  const local = (local: unknown) => ({ games: { signal: { local } } })
  const invalid = [
    {}, null, [], { theme: 'custom' }, { games: [] }, { games: { missing: { local: { tap: 'KeyA' } } } },
    ...[[], {}, { add: ['signal', 'signal'] }, { remove: ['unknown'] }, { add: ['orbit'], remove: ['orbit'] },
      { add: [null] }, { add: ['signal'], name: 'other' }].map(favorites => ({ favorites })),
    { games: { signal: { settings: { practice: true } } } }, { games: { signal: { player: { badge: 'other' } } } },
    local({ tap: 'Escape' }), local({ volume: 0.25 }), local({ volume: 2 }), local({ volume: '0.5' }),
    local({ graphics: true }), local({ tap: {} }), local({ tap: ['KeyA'] }), local({ constructor: 'KeyA' }),
    local(JSON.parse('{"__proto__":"KeyA"}')), local({ tap: 'x'.repeat(settingsBytes) }),
    ...['name', 'history', 'fullscreen', 'token', 'invitation', 'address', 'saves', 'party', 'hardware'].map(key =>
      ({ theme: 'dark', [key]: true }))
  ]
  for (const changes of invalid) {
    assert.deepEqual(await s.post({ type: 'update', version: 0, changes }, token), { type: 'invalid' })
  }
  for (const version of [undefined, '0', null, -1, 0.5, Number.MAX_SAFE_INTEGER]) {
    assert.equal((await s.post({ type: 'erase', version }, token)).type, 'invalid')
  }
  assert.deepEqual(await s.post({ type: 'read' }, token), initial)
})

test('client rejects mismatched replies and marks values its manifest no longer accepts', () => {
  const input = { type: 'update', version: 0, changes: { theme: 'dark' } } as const
  const response = { type: 'settings', reviewed, version: 1, preferences: { games: { signal: { local: { tap: 'Escape' } } } } }
  assert.deepEqual(settingsReply(response, 200, input, sync), { ...response, preferences: { games: { signal: { local: { tap: null } } } } })
  assert(!settingsReply({ ...response, version: 2 }, 200, input, sync))
  assert(!settingsReply({ ...response, accountId: 'test' }, 200, input, sync))
  for (const odd of [undefined, null, [], { Signal: {} }, { signal: null }, { signal: { other: [] } }, { signal: { local: 'tap' } }, { signal: { local: ['tap', 'tap'] } }, { signal: { local: [1] } },
    { signal: { local: ['constructor'] } }, { signal: { player: Array.from({ length: 33 }, (_, n) => 'f' + n) } }, Object.fromEntries(Array.from({ length: 2000 }, (_, n) => ['game' + n, {}]))]) {
    assert(!settingsReply({ ...response, reviewed: odd }, 200, input, sync), JSON.stringify(odd))
  }
  assert(!settingsReply({ ...response, preferences: { name: 'test' } }, 200, input, sync))
  assert(!settingsReply(response, 200, { type: 'erase', version: 0 }, sync))
  assert(!settingsReply({ type: 'conflict' }, 200, input, sync))
})

test('a catalog that changes under a running service changes neither what it says nor what it takes', async t => {
  const live = structuredClone(sync), s = await setup(t, live), device = await s.login()
  const first = await device.updateSettings(0, { games: { signal: { player: { badge: 'mint' } } } })
  assert(first.type === 'settings')
  live.fields.signal = { local: ['tap'] }
  live.games = []
  assert.deepEqual(await device.readSettings(), first)
  assert.equal((await device.updateSettings(1, { games: { signal: { player: { badge: null } } } })).type, 'settings')
})

test('a service starts only with a catalog that fits beside the largest account', () => {
  const many: SyncCatalog = { games: Array.from({ length: 2000 }, (_, n) => definition('game' + n)), fields: {} }
  assert.throws(() => reviewedBy(many), RangeError)
  assert.deepEqual(reviewedBy(sync), reviewed)
})
