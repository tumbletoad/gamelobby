import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAdmission } from '../../relay/admission/service.ts'
import { createVisits, discardVisit, redeemVisits, type Consent } from '../../relay/admission/visits.ts'
import { listenDirectory } from '../../relay/directory/service.ts'
import { catalog as sample } from '../rooms/support.ts'
import { locked, simulatePasswords } from './passwords.ts'

const open = { accountsOnly: false }
const protectedGate = { ...open, password: locked.password }
const id = 'a'.repeat(64)

async function setup(access = open) {
  const accounts = new Map([['one', id], ['two', id]])
  const service = createVisits(token => {
    if (token === 'failure') throw new Error('private resolver error')
    const accountId = accounts.get(String(token))
    if (accountId) return { accountId }
  })
  const host = new AbortController()
  const gate = createAdmission({ listingId: 'b'.repeat(32), signal: host.signal })
  assert.ok(await gate.setAccess(access))
  function connect(account?: string, source = 'shared') {
    const controller = new AbortController()
    const visitor = service.visitor(source, controller.signal, account)
    assert.ok(visitor)
    return { ...visitor, controller }
  }
  return { accounts, service, host, gate, connect }
}

test('withdrawing a listing discards its approvals even when the host and guest stay connected', async t => {
  const catalog = {
    ...sample, revision: 'a'.repeat(64), games: sample.games.map(game => ({ ...game, version: '1.2.3' }))
  }
  const publication = {
    public: true as const, revision: catalog.revision,
    server: { gameId: 'example', mapId: 'solo', version: '1.2.3', players: 2, places: 8,
      space: 59, spectators: 3, password: false, accountsOnly: false }
  }
  const { reserve, close } = await listenDirectory({ catalog, approve: () => undefined })
  t.after(close)
  const service = createVisits(() => undefined)
  t.after(service.close)
  const owner = new AbortController()
  const guest = service.visitor('guest', new AbortController().signal)
  const lease = reserve(owner.signal, publication)
  assert.ok(guest && lease)
  const gate = createAdmission({ listingId: lease.id, signal: lease.signal })
  assert.ok(await gate.setAccess(open))
  assert.ok(lease.renew(publication))
  const consent = await guest.approve(gate)
  assert.ok(consent)
  lease.close()
  assert.equal(owner.signal.aborted, false)
  assert.equal(guest.current(), true)
  assert.equal(redeemVisits(gate, [consent]), undefined)
  assert.equal(await guest.approve(gate), undefined)
  assert.equal(await gate.setAccess(open), false)
})

test('consent is opaque, scoped to the exact handle and redeemed in order once as a group', async () => {
  const { gate, connect } = await setup()
  const other = (await setup()).gate // Same listing ID, different handle.
  const guest = connect()
  const account = connect('one')
  const a = await guest.approve(gate)
  const b = await account.approve(gate)
  const foreign = await guest.approve(other)
  assert.ok(a && b && foreign)
  assert.deepEqual(Reflect.ownKeys(a), [])
  assert.ok(Object.isFrozen(b))
  assert.equal(JSON.stringify([a, b]), '[{},{}]')
  for (const bad of [[], [a, a], [a, foreign], [a, structuredClone(b)], [a, null], [a, 'claim'], Array(65).fill(a)]) {
    assert.equal(redeemVisits(gate, bad as Consent[]), undefined)
  }
  assert.equal(redeemVisits(other, [a]), undefined)
  const joined = redeemVisits(gate, [b, a])
  assert.ok(joined)
  assert.deepEqual(joined.map(m => m.current), [account.current, guest.current])
  assert.deepEqual(Object.keys(joined[0]), ['alias', 'current'])
  assert.notEqual(joined[0].alias, joined[1].alias)
  assert.equal(redeemVisits(gate, [a, b]), undefined)
  const again = await guest.approve(gate)
  assert.ok(again)
  assert.equal(redeemVisits(gate, [again])?.[0].alias, joined[1].alias)
  const elsewhere = redeemVisits(other, [foreign])
  assert.ok(elsewhere)
  assert.notEqual(elsewhere[0].alias, joined[1].alias)
  assert.ok(gate.ban(joined[0].alias))
  assert.equal(await connect('two').approve(gate), undefined)
  guest.controller.abort()
  assert.deepEqual(joined.map(m => m.current()), [true, false])
})

test('discard affects only the exact consent and never refunds password checks across devices', async t => {
  const work = simulatePasswords(t)
  const { gate, connect } = await setup(locked)
  const first = connect('one'), second = connect('two')
  const retained = await second.approve(gate, locked.password)
  assert.ok(retained)
  assert.equal(discardVisit(structuredClone(retained)), false)
  for (let i = 0; i < 4; i++) {
    const consent = await first.approve(gate, locked.password, 'party')
    assert.ok(consent)
    assert.ok(discardVisit(consent))
    assert.equal(discardVisit(consent), false)
    assert.equal(redeemVisits(gate, [consent]), undefined)
  }
  assert.equal(await second.approve(gate, locked.password), undefined)
  assert.equal(work.calls(), 6)
  assert.equal(redeemVisits(gate, [retained])?.[0].current, second.current)
  assert.equal(discardVisit(retained), false)
  work.advance(12_000)
  assert.ok(await first.approve(gate, locked.password))
})

test('discard never refunds source requests', async t => {
  simulatePasswords(t)
  const { gate, connect } = await setup()
  const guest = connect()
  for (let i = 0; i < 128; i++) {
    const consent = await guest.approve(gate)
    assert.ok(consent && discardVisit(consent))
  }
  assert.equal(await connect().approve(gate), undefined)
  assert.ok(await connect(undefined, 'other').approve(gate))
})

test('a session lost just after token issuance leaves no outstanding approvals', async () => {
  const { gate, connect } = await setup()
  for (let i = 0; i < 4; i++) {
    const device = connect('one')
    const pending = device.approve(gate)
    device.controller.abort()
    assert.equal(await pending, undefined)
  }
  assert.ok(await connect('two').approve(gate))
})

test('failed account resolution never becomes guest access and logout invalidates that exact session', async () => {
  const { accounts, gate, service, connect } = await setup()
  accounts.set('invalid', 'bad id')
  for (const token of ['', 'invalid', 'unknown', 'failure', 'x'.repeat(257)]) {
    assert.equal(service.visitor('shared', new AbortController().signal, token), undefined)
  }
  const first = connect('one')
  const second = connect('two')
  const a = await first.approve(gate)
  const b = await second.approve(gate)
  assert.ok(a && b)
  assert.equal(redeemVisits(gate, [a, b]), undefined)
  accounts.delete('one')
  assert.equal(redeemVisits(gate, [a]), undefined)
  accounts.set('one', id)
  assert.equal(first.current(), false)
  assert.equal(await first.approve(gate), undefined)
  const joined = redeemVisits(gate, [b])
  assert.ok(joined)
  assert.ok(joined[0].current())
  accounts.set('two', 'c'.repeat(64))
  assert.equal(joined[0].current(), false)
})

test('approval expiry, access changes, visitor abort and host shutdown all revoke consent', async t => {
  const work = simulatePasswords(t)
  const { gate, connect, host } = await setup()
  const guest = connect()
  const expired = await guest.approve(gate)
  assert.ok(expired)
  work.advance(30_000)
  assert.equal(redeemVisits(gate, [expired]), undefined)
  const old = await guest.approve(gate)
  assert.ok(old)
  assert.ok(await gate.setAccess(locked))
  assert.equal(redeemVisits(gate, [old]), undefined)
  assert.equal(await guest.approve(gate, locked.password), undefined)
  const member = connect('one')
  assert.equal(await member.approve(gate, 'wrong'), undefined)
  const active = await member.approve(gate, locked.password)
  const other = await connect('two').approve(gate, locked.password)
  assert.ok(active && other)
  member.controller.abort()
  assert.equal(redeemVisits(gate, [active]), undefined)
  host.abort()
  assert.equal(redeemVisits(gate, [other]), undefined)
  assert.equal(await connect('two').approve(gate, locked.password), undefined)
})

test('64 protected visitors share a source and get one scheduled check each without retries', async t => {
  const work = simulatePasswords(t)
  const { gate, connect } = await setup(protectedGate)
  const party = Array.from({ length: 64 }, () => connect())
  const pending = party.map(member => member.approve(gate, locked.password))
  assert.equal(work.calls(), 1 + 8)
  const extra = connect()
  assert.equal(await extra.approve(gate, locked.password), undefined)
  const results = await Promise.all(pending)
  assert.ok(results.every(token => token !== undefined))
  const group = redeemVisits(gate, results)
  assert.equal(new Set(group?.map(member => member.alias)).size, 64)
  assert.equal(work.calls(), 1 + 64)
})

test('party consent includes queue time and expires separately from an admitted session', async t => {
  const work = simulatePasswords(t)
  const { gate, connect, accounts } = await setup(protectedGate)
  const guest = connect()
  for (const invalid of [true, null, 90_000, 'long', ['party']]) {
    assert.equal(await guest.approve(gate, locked.password, invalid as 'party'), undefined)
  }
  assert.equal(work.calls(), 1)
  const others = Array.from({ length: 8 }, () => connect().approve(gate, locked.password))
  const cancelled = connect()
  const queued = [guest, connect(), cancelled, connect('one')].map(v => v.approve(gate, locked.password, 'party'))
  assert.equal(work.calls(), 9)
  work.advance(10_000)
  await Promise.all(others)
  const [first, second, lost, logout] = await Promise.all(queued)
  assert.ok(first && second && lost && logout)
  cancelled.controller.abort()
  accounts.delete('one')
  work.advance(79_999)
  assert.equal(redeemVisits(gate, [first, lost]), undefined)
  assert.equal(redeemVisits(gate, [first, logout]), undefined)
  const joined = redeemVisits(gate, [first])
  assert.ok(joined)
  assert.equal(redeemVisits(gate, [first]), undefined)
  work.advance(1)
  assert.equal(redeemVisits(gate, [second]), undefined)
  assert.ok(joined[0].current())
})

test('a queued party hold can expire during another member’s final session check', async t => {
  const work = simulatePasswords(t)
  const { gate, connect } = await setup(protectedGate)
  const others = Array.from({ length: 8 }, () => connect().approve(gate, locked.password))
  const queued = connect().approve(gate, locked.password, 'party')
  work.advance(10_000)
  await Promise.all(others)
  const first = await queued
  let final = false
  const visitors = createVisits(() => {
    if (final) work.advance(1)
    return { accountId: id }
  })
  t.after(visitors.close)
  const last = await visitors.visitor('last', new AbortController().signal, 'one')!.approve(gate, locked.password, 'party')
  assert.ok(first && last)
  work.advance(79_999)
  final = true
  assert.equal(redeemVisits(gate, [first, last]), undefined)
  assert.ok(redeemVisits(gate, [last]))
})

test('queued checks expire or cancel before doing work, including on replacement with the same policy', async t => {
  const work = simulatePasswords(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { gate, connect, accounts } = await setup(protectedGate)
  const fill = () => Array.from({ length: 8 }, () => connect().approve(gate, locked.password))
  const check = () => connect().approve(gate, locked.password)
  const first = fill()
  const timeout = check()
  t.mock.timers.tick(15_000)
  assert.equal(await timeout, undefined)
  await Promise.all(first)
  const second = fill()
  const aborted = connect()
  const lost = [aborted.approve(gate, locked.password), connect('one').approve(gate, locked.password)]
  aborted.controller.abort()
  accounts.delete('one')
  assert.deepEqual(await Promise.all(lost), [undefined, undefined])
  await Promise.all(second)
  const third = fill()
  const stale = check()
  assert.ok(await gate.setAccess(protectedGate))
  assert.equal(await stale, undefined)
  assert.ok((await Promise.all(third)).every(value => value === undefined))
  assert.equal(work.calls(), 2 + 3 * 8)
})

test('one operator bounds outstanding requests across listings and cancels all visitors on close', async t => {
  const work = simulatePasswords(t)
  const { gate, service, connect } = await setup(protectedGate)
  const other = (await setup(protectedGate)).gate
  const live = connect()
  const prior = await live.approve(gate, locked.password)
  assert.ok(prior)
  const pending = [live.approve(gate, locked.password), live.approve(other, locked.password)]
  for (let i = 1; i < 128; i++) {
    const server = i < 64 ? gate : other
    pending.push(connect(undefined, i < 64 ? 'shared' : 'different').approve(server, locked.password))
  }
  const excess = connect(undefined, 'third').approve(other, locked.password)
  assert.equal(work.calls(), 2 + 1 + 8)
  assert.equal(await excess, undefined)
  assert.equal(await pending[1], undefined)
  service.close()
  service.close()
  assert.ok((await Promise.all(pending)).every(value => value === undefined))
  assert.equal(work.calls(), 2 + 1 + 8)
  assert.equal(live.current(), false)
  assert.equal(redeemVisits(gate, [prior]), undefined)
  assert.equal(service.visitor('new', new AbortController().signal), undefined)
})

test('session limits apply per source and globally, and disconnects free capacity after refill', async t => {
  const work = simulatePasswords(t)
  const { service, connect } = await setup()
  const sessions = Array.from({ length: 1024 }, (_, i) => connect(undefined, String(Math.floor(i / 128))))
  work.advance(32_000)
  const signal = new AbortController().signal
  assert.equal(service.visitor('new', signal), undefined)
  sessions[0].controller.abort()
  assert.equal(service.visitor('1', signal), undefined)
  assert.ok(service.visitor('0', signal))
  service.close()
})

test('changing connections and listings preserves source and operator request limits', async t => {
  const work = simulatePasswords(t)
  const { gate, connect } = await setup()
  const other = (await setup()).gate
  for (let source = 0; source < 4; source++) {
    const member = connect(undefined, String(source))
    for (let i = 0; i < 128; i++) await member.approve(gate, 'unexpected')
    member.controller.abort()
    assert.equal(await connect(undefined, String(source)).approve(other), undefined)
  }
  const fresh = connect()
  assert.equal(await fresh.approve(other), undefined)
  work.advance(250)
  assert.ok(await fresh.approve(other))
  assert.ok(await connect(undefined, '0').approve(gate))
})
