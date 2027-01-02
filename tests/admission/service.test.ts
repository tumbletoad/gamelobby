import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { createAdmission, type Principal } from '../../relay/admission/service.ts'

const listingId = 'a'.repeat(32)
const account = { accountId: 'b'.repeat(64), current: () => true }
const local = { visitorId: account.accountId, current: () => true }
const open = { accountsOnly: false }
const locked = { accountsOnly: true, password: 'synthetic 🔐' }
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

test('the operator must verify the same live session for each member', async () => {
  const gate = listing()
  await gate.setAccess(open)
  for (const invalid of [{ accountId: account.accountId }, { ...account, ...local }, { ...local, visitorId: '' },
    { ...account, accountId: 'claim' }, { ...account, current: () => false }, { ...local, current: () => 'yes' }]) {
    assert.equal(await gate.approve(invalid as Principal), undefined)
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
  // Hold the rate limit clock still and simulate only the expensive password work.
  t.mock.method(performance, 'now', () => 0)
  const derive = t.mock.method(crypto, 'scrypt', (...args: Parameters<typeof crypto.scrypt>) => {
    queueMicrotask(() => args[4](null, Buffer.alloc(32)))
  })
  syncBuiltinESMExports()
  t.after(() => {
    derive.mock.restore()
    syncBuiltinESMExports()
  })

  const gate = listing()
  assert.ok(await gate.setAccess({ ...open, password: locked.password }))
  for (const invalid of ['', 'x'.repeat(129), '\ud800']) assert.equal(await gate.approve(local, invalid), undefined)
  let waiting = Array.from({ length: 64 }, (_, i) => visitor(i))
  const tokens: string[] = []
  for (let wave = 0; wave < 4; wave++) {
    const results = await Promise.all(waiting.map(member => gate.approve(member, locked.password)))
    const issued = results.filter(token => token !== undefined)
    assert.equal(issued.length, 16)
    tokens.push(...issued)
    waiting = waiting.filter((_, i) => results[i] === undefined)
    gate.advance(1_000)
  }
  assert.equal(gate.redeem(tokens)?.length, 64)
  assert.equal(await gate.approve(local, locked.password), undefined)
  assert.equal(derive.mock.callCount(), 65) // One setup and exactly 64 checks.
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

test('member storage fills atomically and never evicts returning members or bans', async () => {
  const gate = listing()
  await gate.setAccess(open)
  const aliases = gate.redeem([await gate.issue(account), await gate.issue(local)])
  assert.ok(aliases)
  assert.ok(gate.ban(aliases[0]))
  for (let i = 0; i < 2045; i++) assert.ok(gate.redeem([await gate.issue(visitor(i))]))
  const a = await gate.issue(visitor(2045))
  const b = await gate.issue(visitor(2046))
  assert.equal(gate.redeem([a, b]), undefined)
  assert.ok(gate.redeem([a]))
  assert.equal(gate.redeem([b]), undefined)
  assert.deepEqual(gate.redeem([await gate.issue(local)]), [aliases[1]])
  assert.equal(await gate.approve(account), undefined)
})
