import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { test, type TestContext } from 'node:test'
import { createAdmission } from '../../relay/admission/service.ts'
import { createVisits, discardVisit, redeemVisits, type Consent } from '../../relay/admission/visits.ts'
import { createProposal } from '../../relay/proposal/service.ts'
import { serverName } from '../../shared/directory.ts'
import { validProposal } from '../../shared/proposal.ts'
import { partyLimit } from '../../shared/protocol.ts'
import { locked, simulatePasswords } from '../admission/passwords.ts'
import { catalog } from '../rooms/support.ts'

const leaderId = randomUUID(), a = randomUUID(), b = randomUUID(), outsider = randomUUID()
const id = 'a'.repeat(32)
const listing = {
  id, name: serverName(id), gameId: 'example', mapId: 'solo', version: '1', players: 2,
  places: 8, space: 59, spectators: 3, password: true, accountsOnly: false
}
const grant = () => ({ private: randomUUID() })
const never = () => assert.fail('Unexpected call')

function fixture<T extends object = ReturnType<typeof grant>>(t: TestContext,
  members: readonly string[] = [leaderId], holdForParty?: true, discard?: (value: T) => void) {
  const controller = new AbortController()
  let elapsed = 0, changes = 0
  const options = {
    catalog, server: { ...listing }, members, leaderId, signal: controller.signal, holdForParty, discard,
    changed() { changes++ }, clock: () => elapsed
  }
  const proposal = createProposal<T>(options)
  t.after(proposal.end)
  return { ...proposal, controller, options, advance(ms: number) { elapsed += ms }, changes: () => changes }
}

test('only canonical party members and catalog listings can form a proposal', t => {
  const full = [leaderId, ...Array.from({ length: partyLimit - 1 }, () => randomUUID())]
  const { snapshot, options } = fixture(t, full)
  const initial = snapshot()!
  assert.deepEqual(initial.answers, {})
  assert(validProposal(catalog, initial, full))
  assert.notEqual(fixture(t).snapshot()!.id, initial.id)
  for (const members of [[], [leaderId, leaderId], [...full, outsider], [leaderId, 'bad'], [leaderId, ''], Array(1)]) {
    assert.throws(() => createProposal({ ...options, members }))
    assert(!validProposal(catalog, initial, members))
  }
  assert.throws(() => createProposal({ ...options, leaderId: outsider }))
  assert.throws(() => createProposal({ ...options, server: { ...listing, version: 'stale' } }))
})

test('reject malformed JSON, unknown members, private fields and impossible answers', t => {
  const members = [leaderId, a]
  const { answer, snapshot } = fixture(t, members)
  answer(a, 'watch')
  const valid = snapshot()!
  assert(validProposal(catalog, JSON.parse(JSON.stringify(valid)), members))
  for (const invalid of [
    null, [], {}, { ...valid, extra: true }, { ...valid, id: 'invalid' }, { ...valid, id: [valid.id] },
    ...[null, -1, 0, 0.1, NaN, Infinity, 2 ** 53, '100'].map(expiresAt => ({ ...valid, expiresAt })),
    ...[null, { ...listing, modeId: 'missing' }, { ...listing, players: 9 }, { ...listing, password: 'secret' },
      { ...listing, extra: 1 }].map(server => ({ ...valid, server })),
    ...[null, [], { [outsider]: { choice: 'pass' } }, JSON.parse('{"__proto__":{"choice":"pass"}}')].map(
      answers => ({ ...valid, answers })),
    ...[null, [], {}, { choice: 'pass', access: 'needed' }, { choice: 'play' }, { choice: 'watch', access: 'yes' },
      { choice: 'other', access: 'approved' }, { choice: 'play', access: 'approved', token: 'secret' },
      { choice: 'pass', grant: {} }].map(reply => ({ ...valid, answers: { [a]: reply } }))
  ]) assert(!validProposal(catalog, invalid, members))
})

test('only the leader commits the whole selected group in roster order, even after passing', async t => {
  const members = [a, leaderId, b]
  const p = fixture(t, members)
  members.pop()
  p.options.server.players = 8
  assert.equal(p.answer(outsider, 'play'), false)
  assert.equal(p.answer(a, 'invalid' as 'play'), false)
  assert.equal(p.cancel(a), false)
  assert.equal(p.confirm(a, never), 'leader')
  assert.equal(p.confirm(leaderId, never), 'waiting')
  assert.equal(p.changes(), 0)
  for (const member of [a, b, leaderId]) assert(p.answer(member, 'pass'))
  assert.equal(p.confirm(leaderId, never), 'empty')
  p.answer(b, 'watch')
  p.answer(a, 'play')
  const first = grant(), second = grant()
  assert(await p.approve(b, 'watch', async () => second))
  assert.equal(p.confirm(leaderId, never), 'access')
  assert(await p.approve(a, 'play', async () => first))
  assert(p.answer(a, 'play'))
  assert.equal(p.changes(), 7)
  const snapshot = p.snapshot()!
  assert(validProposal(catalog, snapshot, [a, leaderId, b]))
  const answers = {
    [a]: { choice: 'play', access: 'approved' }, [b]: { choice: 'watch', access: 'approved' },
    [leaderId]: { choice: 'pass' }
  }
  assert.deepEqual(snapshot, { id: snapshot.id, expiresAt: snapshot.expiresAt, server: listing, answers })
  snapshot.answers[a].choice = 'pass'
  snapshot.server.version = 'changed'
  assert.deepEqual(p.snapshot()!.answers, answers)
  assert.deepEqual(p.snapshot()!.server, listing)
  assert.equal(p.confirm(leaderId, () => false), 'refused')
  assert.equal(p.confirm(leaderId, (grants, ids) => {
    assert.deepEqual(ids, [a, b])
    assert.equal(grants.length, 2)
    assert.equal(grants[0], first)
    assert.equal(grants[1], second)
    assert.equal(p.confirm(leaderId, never), 'closed')
    assert(!p.answer(b, 'pass'))
    return true
  }), 'confirmed')
  assert.equal(p.snapshot(), undefined)
  assert.equal(p.confirm(leaderId, never), 'closed')
  assert.equal(p.changes(), 8)
})

test('one pending check per actor survives changes, but its result cannot follow a new answer', async t => {
  const p = fixture(t, [leaderId, a])
  const unused = t.mock.fn(async () => grant())
  assert(!await p.approve(leaderId, 'play', unused))
  p.answer(leaderId, 'play')
  p.answer(a, 'watch')
  assert(!await p.approve(outsider, 'play', unused))
  assert(!await p.approve(a, 'play', unused))
  const pending = p.approve(leaderId, 'play', async () => grant())
  p.answer(leaderId, 'pass')
  p.answer(leaderId, 'play')
  const duplicate = p.approve(leaderId, 'play', unused)
  assert(await p.approve(a, 'watch', async () => grant()))
  assert(!await p.approve(a, 'watch', unused))
  assert(!await duplicate)
  assert.equal(unused.mock.callCount(), 0)
  assert(!await pending)
  assert.deepEqual(p.snapshot()!.answers[leaderId], { choice: 'play', access: 'needed' })
  assert.equal(p.confirm(leaderId, never), 'access')
  assert(!await p.approve(leaderId, 'play', async () => { throw new Error('private') }))
  assert.deepEqual(p.snapshot()!.answers[leaderId], { choice: 'play', access: 'refused' })
  assert(await p.approve(leaderId, 'play', async () => grant()))
  p.answer(leaderId, 'watch')
  assert.equal(p.confirm(leaderId, never), 'access')
  assert.deepEqual(p.snapshot()!.answers[leaderId], { choice: 'watch', access: 'needed' })
})

test('one visitor can switch roles repeatedly without exhausting the four outstanding approvals', async t => {
  const discard = t.mock.fn(discardVisit)
  const p = fixture<Consent>(t, [leaderId], true, discard)
  const visitors = createVisits(() => undefined)
  const gate = createAdmission({ listingId: id, signal: p.options.signal })
  t.after(visitors.close)
  t.after(gate.close)
  assert.ok(await gate.setAccess({ accountsOnly: false }))
  const visitor = visitors.visitor('shared', p.options.signal)!
  for (let i = 0; i < 8; i++) {
    const choice = i % 2 ? 'watch' : 'play'
    assert.ok(p.answer(leaderId, choice))
    assert.equal(discard.mock.callCount(), i)
    assert.ok(await p.approve(leaderId, choice, () => visitor.approve(gate, undefined, 'party')))
    assert.ok(p.answer(leaderId, choice))
    assert.equal(discard.mock.callCount(), i)
  }
  assert.equal(p.confirm(leaderId, () => false), 'refused')
  assert.equal(p.confirm(leaderId, consents => !!redeemVisits(gate, consents)), 'confirmed')
  assert.equal(discard.mock.callCount(), 7)
})

test('reset preserves the choice, clears refused access and invalidates pending checks before retry', async t => {
  const released: unknown[] = []
  const p = fixture(t, [leaderId, a], true, value => {
    released.push([value, p.snapshot()?.answers[a]])
  })
  assert.equal(p.resetAccess(outsider), false)
  assert.equal(p.resetAccess(a), false)
  p.answer(leaderId, 'pass')
  assert.equal(p.resetAccess(leaderId), false)
  p.answer(a, 'watch')
  const needed = { choice: 'watch', access: 'needed' }
  const first = grant(), stale = grant(), last = grant()
  assert.ok(await p.approve(a, 'watch', async () => first))
  assert.ok(p.resetAccess(a))
  assert.deepEqual(released, [[first, needed]])
  assert.equal(p.confirm(leaderId, never), 'access')
  assert.equal(await p.approve(a, 'watch', async () => undefined), false)
  assert.equal(p.snapshot()!.answers[a].access, 'refused')
  assert.ok(p.resetAccess(a))
  assert.deepEqual(p.snapshot()!.answers[a], needed)
  const pending = p.approve(a, 'watch', async () => stale)
  assert.ok(p.resetAccess(a))
  const unused = t.mock.fn(async () => grant())
  assert.equal(await p.approve(a, 'watch', unused), false)
  assert.equal(unused.mock.callCount(), 0)
  assert.equal(await pending, false)
  assert.deepEqual(released, [[first, needed], [stale, needed]])
  assert.ok(await p.approve(a, 'watch', async () => last))
  assert.equal(p.confirm(a, never), 'leader')
  assert.equal(p.confirm(leaderId, grants => {
    assert.equal(p.resetAccess(a), false)
    return grants[0] === last
  }), 'confirmed')
  assert.equal(p.resetAccess(a), false)
  assert.equal(released.length, 2)
})

test('obsolete requests and expiring grants release exactly once after clearing state', async t => {
  const released: unknown[] = []
  const p = fixture(t, [leaderId], undefined, value => {
    released.push([value, p.snapshot()?.answers[leaderId]])
  })
  const first = grant(), expired = grant(), late = grant()
  p.answer(leaderId, 'play')
  const stale = p.approve(leaderId, 'play', async () => first)
  p.answer(leaderId, 'pass')
  assert.equal(await stale, false)
  p.answer(leaderId, 'play')
  assert.ok(await p.approve(leaderId, 'play', async () => expired))
  p.advance(30_000)
  assert.equal(p.confirm(leaderId, never), 'access')
  const delayed = p.approve(leaderId, 'play', async () => late)
  p.advance(30_000)
  assert.equal(await delayed, false)
  p.end()
  const needed = { choice: 'play', access: 'needed' }
  assert.deepEqual(released, [[first, { choice: 'pass' }], [expired, needed], [late, needed]])
})

test('closure drops held and late approvals, including a failed callback after an abort', async t => {
  for (const cause of ['cancel', 'abort', 'expiry', 'refused', 'confirmed']) {
    const released: unknown[] = []
    const p = fixture(t, [leaderId, a], true, value => released.push([value, p.snapshot()]))
    const held = grant(), late = grant()
    p.answer(leaderId, 'play')
    p.answer(a, 'watch')
    assert.ok(await p.approve(leaderId, 'play', async () => held))
    const pending = p.approve(a, 'watch', async () => late)
    if (cause === 'cancel') assert.ok(p.cancel(leaderId))
    if (cause === 'abort') p.controller.abort()
    if (cause === 'expiry') {
      p.advance(90_000)
      assert.equal(p.snapshot(), undefined)
    }
    if (cause === 'refused' || cause === 'confirmed') {
      p.answer(a, 'pass')
      assert.equal(p.confirm(leaderId, () => {
        p.controller.abort()
        assert.deepEqual(released, [])
        return cause === 'confirmed'
      }), cause)
    }
    const expected = cause === 'confirmed' ? [] : [[held, undefined]]
    assert.deepEqual(released, expected)
    assert.equal(await pending, false)
    p.end()
    assert.deepEqual(released, [...expected, [late, undefined]])
  }
})

test('a late refusal cannot replace approval for the same actor on a new proposal', async t => {
  const old = fixture(t)
  old.answer(leaderId, 'play')
  let refuse!: () => void
  const pending = old.approve(leaderId, 'play', () => new Promise(resolve => {
    refuse = () => resolve(undefined)
  }))
  old.end()
  const next = fixture(t)
  next.answer(leaderId, 'play')
  const current = grant()
  assert(await next.approve(leaderId, 'play', async () => current))
  refuse()
  assert(!await pending)
  assert.equal(next.confirm(leaderId, grants => grants[0] === current), 'confirmed')
})

test('elapsed time limits pending checks and grants even before timers run', async t => {
  const p = fixture(t)
  p.answer(leaderId, 'play')
  const stale = p.approve(leaderId, 'play', async () => grant())
  p.advance(30_000)
  assert(!await stale)
  assert(await p.approve(leaderId, 'play', async () => grant(), Date.now() + 60_000))
  p.advance(30_000)
  assert.equal(p.confirm(leaderId, never), 'access')
  assert.equal(p.snapshot()!.answers[leaderId].access, 'needed')
  const unused = t.mock.fn(async () => grant())
  assert(!await p.approve(leaderId, 'play', unused, Date.now()))
  assert(!await p.approve(leaderId, 'play', unused, NaN))
  assert.equal(unused.mock.callCount(), 0)
  assert(await p.approve(leaderId, 'play', async () => grant(), Date.now() + 500))
  p.advance(500)
  assert.equal(p.confirm(leaderId, never), 'access')
  p.advance(29_500)
  assert.equal(p.confirm(leaderId, never), 'closed')
  assert.equal(p.snapshot(), undefined)
})

test('eight members can decide over 89 seconds with one password check each', async t => {
  const work = simulatePasswords(t)
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const members = [leaderId, ...Array.from({ length: 7 }, () => randomUUID())]
  type Permit = Readonly<{ choice: 'play' | 'watch'; consent: Consent }>
  const p = fixture<Permit>(t, members, true)
  const visitors = createVisits(() => undefined)
  const gate = createAdmission({ listingId: id, signal: p.options.signal })
  t.after(visitors.close)
  t.after(gate.close)
  assert.ok(await gate.setAccess({ accountsOnly: false, password: locked.password }))
  for (const actor of members) {
    if (actor !== leaderId) {
      work.advance(12_800)
      p.advance(12_800)
      t.mock.timers.setTime(Date.now() + 12_800)
    }
    const visitor = visitors.visitor('shared', p.options.signal)!
    const choice = actor === leaderId ? 'watch' : 'play'
    assert.ok(p.answer(actor, choice))
    assert.ok(await p.approve(actor, choice, async () => {
      const consent = await visitor.approve(gate, locked.password, 'party')
      return consent && Object.freeze({ choice, consent })
    }))
  }
  assert.equal(work.calls(), 9)
  assert.equal(p.confirm(leaderId, (permits, ids) => {
    assert.deepEqual(ids, members)
    assert.equal(permits[0].choice, 'watch')
    return redeemVisits(gate, permits.map(permit => permit.consent))?.length === 8
  }), 'confirmed')
})

test('party grants respect shorter deadlines, changed answers, cancellation and the original proposal clocks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  for (const cause of ['cancel', 'abort', 'elapsed', 'wall']) {
    const p = fixture(t, [leaderId], true)
    for (const invalid of [false, null, 90_000, 'party']) {
      assert.throws(() => createProposal({ ...p.options, holdForParty: invalid as true }))
    }
    p.answer(leaderId, 'play')
    assert.ok(await p.approve(leaderId, 'play', async () => grant(), Date.now() + 500))
    p.advance(500)
    assert.equal(p.confirm(leaderId, never), 'access')
    assert.ok(await p.approve(leaderId, 'play', async () => grant()))
    p.answer(leaderId, 'pass')
    p.answer(leaderId, 'play')
    assert.equal(p.confirm(leaderId, never), 'access')
    t.mock.timers.setTime(Date.now() + 500)
    assert.ok(await p.approve(leaderId, 'play', async () => grant(), Number.MAX_SAFE_INTEGER))
    p.advance(89_499)
    assert.equal(p.snapshot()!.answers[leaderId].access, 'approved')
    if (cause === 'cancel') assert.ok(p.cancel(leaderId))
    if (cause === 'abort') p.controller.abort()
    if (cause === 'elapsed') p.advance(1)
    if (cause === 'wall') t.mock.timers.setTime(Date.now() + 89_500)
    assert.equal(p.confirm(leaderId, never), 'closed')
  }
})

test('wall time invalidates one grant without admitting the rest or losing their grants', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const p = fixture(t, [leaderId, a])
  p.answer(leaderId, 'play')
  p.answer(a, 'watch')
  assert(await p.approve(leaderId, 'play', async () => grant()))
  t.mock.timers.setTime(1_001)
  const spectator = grant()
  assert(await p.approve(a, 'watch', async () => spectator))
  t.mock.timers.setTime(31_000)
  assert.equal(p.confirm(leaderId, never), 'access')
  p.answer(leaderId, 'pass')
  assert.equal(p.confirm(leaderId, grants => grants.length === 1 && grants[0] === spectator), 'confirmed')
})

test('idle parties receive changes at the earlier grant deadline and proposal expiry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const p = fixture(t)
  assert.equal(p.snapshot()!.expiresAt, 91_000)
  p.answer(leaderId, 'watch')
  assert(await p.approve(leaderId, 'watch', async () => grant(), Date.now() + 200))
  t.mock.timers.tick(199)
  assert.equal(p.changes(), 2)
  t.mock.timers.tick(1)
  assert.equal(p.changes(), 3)
  assert.equal(p.snapshot()!.answers[leaderId].access, 'needed')
  t.mock.timers.tick(89_800)
  assert.equal(p.changes(), 4)
  assert.equal(p.snapshot(), undefined)
})

test('cancellation, stop, abort and wall expiry invalidate outstanding checks exactly once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  for (const cause of ['cancel', 'stop', 'abort', 'expiry']) {
    const p = fixture(t)
    p.answer(leaderId, 'play')
    const pending = p.approve(leaderId, 'play', async () => grant())
    if (cause === 'cancel') assert(p.cancel(leaderId))
    if (cause === 'stop') p.end()
    if (cause === 'abort') p.controller.abort()
    if (cause === 'expiry') t.mock.timers.setTime(Date.now() + 90_000)
    assert(!await pending)
    assert.equal(p.snapshot(), undefined)
    assert(!p.answer(leaderId, 'play'))
    const unused = t.mock.fn(async () => grant())
    assert(!await p.approve(leaderId, 'play', unused))
    assert.equal(unused.mock.callCount(), 0)
    assert.equal(getEventListeners(p.options.signal, 'abort').length, 0)
    p.end()
    assert.equal(p.changes(), 2)
    p.controller.abort()
    assert.equal(createProposal(p.options).snapshot(), undefined)
  }
})
