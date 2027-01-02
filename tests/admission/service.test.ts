import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAdmission, type Principal } from '../../relay/admission/service.ts'
import { locked, simulatePasswords } from './passwords.ts'

const listingId = 'a'.repeat(32)
const account = { accountId: 'b'.repeat(64), current: () => true }
const local = { visitorId: account.accountId, current: () => true }
const open = { accountsOnly: false }
const visitor = (n: number) => ({ visitorId: String(n).padStart(16, '0'), current: () => true })

function listing(id = listingId) {
  const host = new AbortController()
  let time = 0
  const gate = createAdmission({ listingId: id, signal: host.signal, clock: () => time })
  async function issue(principal: Principal, password?: string) {
    const token = await gate.approve(principal, password)
    assert.ok(token)
    assert.match(token, /^[\w-]{43}$/)
    return token
  }
  return { ...gate, host, issue, advance: (ms: number) => { time += ms } }
}

test('only ordered aliases leave the operator, scoped to one server and identity kind', async () => {
  const gate = listing()
  const other = listing('c'.repeat(32))
  const principal = { ...account, address: 'synthetic-address', session: 'synthetic-session', deviceId: 'synthetic-device' }
  for (const server of [gate, other]) assert.ok(await server.setAccess(open))
  const a = await gate.issue(principal)
  const b = await gate.issue(local)
  const aliases = gate.redeem([b, a])
  assert.ok(aliases)
  assert.equal(aliases.length, 2)
  for (const alias of aliases) {
    assert.match(alias, /^[\w-]{43}$/)
    assert.ok(![a, b, principal.accountId, principal.deviceId, principal.address, principal.session].includes(alias))
  }
  assert.notEqual(aliases[0], aliases[1])
  assert.deepEqual(gate.redeem([await gate.issue(account)]), [aliases[1]])
  assert.deepEqual(gate.redeem([await gate.issue(local)]), [aliases[0]])
  const foreign = other.redeem([await other.issue(account)])
  assert.ok(foreign)
  assert.notEqual(foreign[0], aliases[1])
  assert.equal(gate.ban(foreign[0]), false)
  assert.equal(gate.ban(aliases[1].slice(0, -1) + '!'), false)
  assert.equal(gate.ban(a), false)
  assert.equal(gate.redeem(aliases), undefined)
})

test('invalid, duplicate, foreign, or spent approvals never consume the rest of the group', async () => {
  const gate = listing()
  const other = listing('d'.repeat(32))
  await gate.setAccess(open)
  await other.setAccess(open)
  const a = await gate.issue(account)
  const sibling = await gate.issue(account)
  const b = await gate.issue(local)
  const foreign = await other.issue(local)
  for (const group of [[], [a, a], [a, sibling], [a, foreign], [a, ''], [a, 'x'.repeat(43)],
    [a, 'x'.repeat(10000)], [a, null], [a, {}], null, a]) {
    assert.equal(gate.redeem(group as string[]), undefined)
  }
  assert.ok(other.redeem([foreign]))
  assert.equal(gate.redeem([a, b])?.length, 2)
  assert.equal(gate.redeem([a, b]), undefined)
  assert.equal(gate.redeem([sibling, b]), undefined)
  assert.ok(gate.redeem([sibling]))
})

test('expiry applies to each member through the final session check', async () => {
  const gate = listing()
  await gate.setAccess(open)
  const a = await gate.issue(account)
  gate.advance(29_999)
  let advance = false
  const b = await gate.issue({ ...local, current: () => {
    if (advance) gate.advance(1)
    return true
  } })
  advance = true
  assert.equal(gate.redeem([a, b]), undefined)
  assert.equal(gate.redeem([a]), undefined)
  assert.ok(gate.redeem([b]))
})

test('only explicit party tokens include password work in a 90-second limit on either clock', async t => {
  const work = simulatePasswords(t)
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const gate = listing()
  await gate.setAccess(locked)
  for (const invalid of [true, null, 90_000, 'long', ['party']]) {
    assert.equal(await gate.approve(account, locked.password, invalid as 'party'), undefined)
  }
  assert.equal(work.calls(), 1)
  for (const advance of [gate.advance, (ms: number) => t.mock.timers.setTime(Date.now() + ms)]) {
    const checking = [gate.approve(account, locked.password), gate.approve(account, locked.password, 'party')]
    advance(10_000)
    const [normal, party] = await Promise.all(checking)
    assert.ok(normal && party)
    advance(30_000)
    assert.equal(gate.redeem([normal]), undefined)
    advance(50_000)
    assert.equal(gate.redeem([party]), undefined)
    work.advance(90_000)
    const late = gate.approve(account, locked.password, 'party')
    advance(90_000)
    assert.equal(await late, undefined)
  }
})

test('the operator must verify the same live session for each member', async () => {
  const gate = listing()
  await gate.setAccess(open)
  for (const invalid of [{ accountId: account.accountId }, { ...account, ...local }, { ...local, visitorId: '' },
    { ...account, accountId: 'claim' }, { ...account, current: () => false }, { ...local, current: () => 'yes' }]) {
    assert.equal(await gate.approve(invalid as Principal), undefined)
    assert.equal(await gate.approve(gate.partyPrincipal(invalid as Principal), undefined, 'party'), undefined)
  }
  let session: string | undefined = account.accountId
  const a = await gate.issue({ ...account, current: () => session === account.accountId })
  let connected = true
  const b = await gate.issue({ ...local, current: () => {
    if (!connected) throw new Error('private synthetic error')
    return true
  } })
  const valid = await gate.issue(visitor(1))
  session = undefined
  connected = false
  assert.equal(gate.redeem([valid, a]), undefined)
  assert.equal(gate.redeem([valid, b]), undefined)
  assert.ok(gate.redeem([valid]))
})

test('access changes invalidate outstanding and in-flight checks and fail closed', async () => {
  const gate = listing()
  assert.equal(await gate.approve(local), undefined)
  assert.ok(await gate.setAccess(open))
  const guest = await gate.issue(local)
  const change = gate.setAccess(locked)
  assert.equal(gate.redeem([guest]), undefined)
  assert.equal(await gate.approve(account), undefined)
  assert.ok(await change)
  assert.equal(await gate.approve(local, locked.password), undefined)
  for (const password of [undefined, '', {}, 'x'.repeat(129), '\ud800', 'wrong']) {
    assert.equal(await gate.approve(account, password), undefined)
  }
  const prior = await gate.issue(account, locked.password)
  const checking = gate.approve(account, locked.password)
  assert.ok(await gate.setAccess({ ...locked, password: 'next' }))
  assert.equal(await checking, undefined)
  assert.equal(gate.redeem([prior]), undefined)
  assert.equal(await gate.approve(account, locked.password), undefined)
  assert.ok(gate.redeem([await gate.issue(account, 'next')]))
  const stale = gate.setAccess(locked)
  assert.equal(await gate.setAccess({ ...open, password: '' }), false)
  assert.equal(await stale, false)
  assert.equal(await gate.approve(local), undefined)
})

test('a full protected party retries busy checks without spending extra attempts', async t => {
  const work = simulatePasswords(t)
  const gate = listing()
  assert.ok(await gate.setAccess({ ...open, password: locked.password }))
  for (const invalid of ['', 'x'.repeat(129), '\ud800']) assert.equal(await gate.approve(local, invalid), undefined)
  let waiting = Array.from({ length: 64 }, (_, i) => visitor(i))
  const tokens: string[] = []
  for (let wave = 0; wave < 4; wave++) {
    const checks = waiting.map(member => gate.approve(member, locked.password))
    if (wave === 0) {
      // This member still needs a first real attempt after five extra busy refusals.
      const retries = Array.from({ length: 5 }, () => gate.approve(waiting[63], locked.password))
      assert.ok((await Promise.all(retries)).every(token => token === undefined))
    }
    const results = await Promise.all(checks)
    const issued = results.filter(token => token !== undefined)
    assert.equal(issued.length, 16)
    tokens.push(...issued)
    waiting = waiting.filter((_, i) => results[i] === undefined)
    gate.advance(1_000)
  }
  assert.equal(gate.redeem(tokens)?.length, 64)
  assert.equal(await gate.approve(local, locked.password), undefined)
  assert.equal(work.calls(), 65) // One setup and exactly 64 checks.
})

test('one identity cannot spend the listing budget and gains one retry after 12 seconds', async t => {
  const work = simulatePasswords(t)
  const gate = listing()
  await gate.setAccess({ ...open, password: locked.password })
  for (let i = 0; i < 5; i++) assert.equal(await gate.approve(account, 'wrong'), undefined)
  for (let i = 0; i < 64; i++) assert.equal(await gate.approve({ ...account }, locked.password), undefined)
  assert.equal(work.calls(), 6)
  for (let i = 0; i < 59; i++) await gate.issue(visitor(i), locked.password)
  assert.equal(await gate.approve(local, locked.password), undefined)
  work.advance(11_999)
  assert.equal(await gate.approve(account, locked.password), undefined)
  work.advance(1)
  await gate.issue(account, locked.password)
  assert.equal(await gate.approve(account, locked.password), undefined)
  // Two fresh parties would overflow the identity table without pruning.
  for (let wave = 1; wave <= 2; wave++) {
    work.advance(64_000)
    gate.advance(64_000)
    for (let i = 0; i < 64; i++) await gate.issue(visitor(64 * wave + i), locked.password)
  }
})

test('a ban follows the account across session and access changes on this server alone', async () => {
  const gate = listing()
  const other = listing('e'.repeat(32))
  await gate.setAccess(open)
  await other.setAccess(open)
  const aliases = gate.redeem([await gate.issue(account)])
  assert.ok(aliases)
  const a = await gate.issue(account)
  const b = await gate.issue(local)
  assert.ok(gate.ban(aliases[0]))
  assert.equal(gate.redeem([b, a]), undefined)
  assert.ok(gate.redeem([b]))
  await gate.setAccess({ accountsOnly: true })
  assert.equal(await gate.approve({ ...account, current: () => true }), undefined)
  assert.ok(other.redeem([await other.issue(account)]))
})

test('revocation of an earlier member during the last session check stops the group', async () => {
  const gate = listing()
  await gate.setAccess(open)
  const aliases = gate.redeem([await gate.issue(account)])
  assert.ok(aliases)
  const first = await gate.issue(account)
  let revoke = false
  const last = await gate.issue({ ...local, current: () => !revoke || gate.ban(aliases[0]) })
  revoke = true
  assert.equal(gate.redeem([first, last]), undefined)
  assert.ok(gate.redeem([last]))
})

test('withdrawal and host revocation are final, including during password work', async () => {
  const gate = listing()
  await gate.setAccess(locked)
  let live = true
  const check = gate.approve({ ...account, current: () => live }, locked.password)
  live = false
  assert.equal(await check, undefined)
  const token = await gate.issue(account, locked.password)
  const pending = gate.approve(account, locked.password)
  gate.host.abort()
  assert.equal(await pending, undefined)
  assert.equal(gate.redeem([token]), undefined)
  assert.equal(await gate.setAccess(open), false)
  assert.equal(await createAdmission({ listingId, signal: gate.host.signal }).setAccess(open), false)
  const other = listing()
  const change = other.setAccess(locked)
  other.close()
  other.close()
  assert.equal(await change, false)
  assert.equal(await other.approve(account, locked.password), undefined)
  assert.equal(await other.setAccess(open), false)
})

test('pending approvals are bounded per visitor and listing, and expire without evicting valid groups', async () => {
  const gate = listing()
  await gate.setAccess(open)
  const tokens: string[] = []
  for (let i = 0; i < 256; i++) {
    if (i === 4) assert.equal(await gate.approve(visitor(0)), undefined)
    tokens.push(await gate.issue(visitor(Math.floor(i / 4))))
  }
  assert.equal(await gate.approve(local), undefined)
  assert.ok(gate.redeem([tokens[1]]))
  const extra = await gate.issue(local)
  const group = tokens.filter((_, i) => i % 4 === 0)
  assert.equal(gate.redeem([...group, extra]), undefined)
  assert.equal(gate.redeem(group)?.length, 64)
  gate.advance(30_000)
  assert.equal(gate.redeem([extra]), undefined)
  assert.ok(await gate.issue(local))
})

test('discard frees exactly one listing slot for the next visitor', async () => {
  const gate = listing()
  const other = listing()
  await gate.setAccess(open)
  await other.setAccess(open)
  const foreign = await other.issue(account)
  const token = await gate.issue(account)
  const sibling = await gate.issue(account)
  for (let i = 0; i < 254; i++) await gate.issue(visitor(i))
  for (const invalid of [foreign, null, {}, [token], 'x'.repeat(10_000)]) {
    assert.equal(gate.discard(invalid as string), false)
  }
  assert.equal(await gate.approve(local), undefined)
  assert.ok(gate.discard(token))
  assert.equal(gate.discard(token), false)
  assert.equal(gate.redeem([token]), undefined)
  const next = await gate.issue(local)
  assert.equal(await gate.approve(visitor(255)), undefined)
  assert.ok(gate.redeem([sibling, next]))
  assert.equal(gate.discard(next), false)
  assert.ok(other.redeem([foreign]))
})

test('turnover consumes no ban slots and a full ban list preserves existing bans', async () => {
  const gate = listing()
  await gate.setAccess(open)
  const aliases = gate.redeem([await gate.issue(account), await gate.issue(local)])
  assert.ok(aliases)
  assert.ok(gate.ban(aliases[0]))
  for (let i = 0; i < 2048; i++) {
    const alias = gate.redeem([await gate.issue(visitor(i))])
    assert.ok(alias)
    if (i > 0) assert.ok(gate.ban(alias[0]))
  }
  assert.ok(gate.ban(aliases[0]))
  assert.equal(gate.ban(aliases[1]), false)
  assert.ok(gate.redeem([await gate.issue(visitor(2048))]))
  assert.deepEqual(gate.redeem([await gate.issue(local)]), [aliases[1]])
  assert.equal(await gate.approve(account), undefined)
})
