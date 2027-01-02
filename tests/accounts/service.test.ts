import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { createAccounts, type AccountOptions } from '../../relay/accounts/service'
import { opaque, sessionMs } from '../../shared/accounts'

const address = 'Player+one@example.invalid'
const minute = 60_000

function setup(t: TestContext, options: Partial<AccountOptions> = {}) {
  const mail: { email: string; code: string }[] = []
  let now = 0
  const service = createAccounts({ clock: () => now, deliver: async message => { mail.push(message) }, ...options })
  t.after(() => service.close())
  function request(email = address) {
    const reply = service.handle({ type: 'request', email })
    assert(reply.type === 'pending' && opaque(reply.challenge))
    assert(Object.keys(reply).length === 2)
    return reply.challenge
  }
  function verify(challenge: string, code: string) {
    return service.handle({ type: 'verify', challenge, code })
  }
  async function login(email = address) {
    const challenge = request(email)
    await flush()
    const session = verify(challenge, mail.at(-1)!.code)
    assert(session.type === 'session' && opaque(session.token))
    const identity = service.resolve(session.token)
    assert(identity && opaque(identity.accountId))
    assert.deepEqual(Object.keys(identity), ['accountId'])
    return { token: session.token, id: identity.accountId, challenge, expiresAt: session.expiresAt }
  }
  return { ...service, request, verify, login, mail, advance(ms: number) { now += ms } }
}

test('one use, sibling invalidation, private identity and independent sessions', async t => {
  const s = setup(t)
  const first = s.request()
  await flush()
  s.advance(minute)
  const a = await s.login('Player+one@EXAMPLE.INVALID')
  assert(s.mail.every(m => m.email === address && /^[0-9]{8}$/.test(m.code)))
  assert.equal(s.verify(first, s.mail[0].code).type, 'invalid')
  assert.equal(s.verify(a.challenge, s.mail[1].code).type, 'invalid')
  assert(!s.resolve(a.id) && !s.resolve(first) && !s.resolve({ token: a.token }))
  s.advance(minute)
  const b = await s.login()
  assert(a.id === b.id && a.token !== b.token)
  s.advance(13 * minute) // First send falls out of the case-insensitive recipient budget.
  const c = await s.login(address.toLowerCase())
  assert(c.id !== b.id)
  for (let i = 0; i < 2; i++) assert.equal(s.handle({ type: 'revoke' }, a.token).type, 'revoked')
  assert(!s.resolve(a.token) && s.resolve(b.token))
  s.advance(sessionMs - 13 * minute - 1)
  assert(s.resolve(b.token))
  s.advance(1)
  assert(!s.resolve(b.token) && s.resolve(c.token))
  s.close()
  assert(!s.resolve(c.token))
})

test('suppression preserves the original handle and limits guesses, resends and code lifetime', async t => {
  const s = setup(t)
  const first = s.request()
  const suppressed = s.request(address.toLowerCase())
  await flush()
  assert.equal(s.mail.length, 1)
  const code = s.mail[0].code
  assert.equal(s.verify(suppressed, code).type, 'invalid')
  const wrong = code === '12345678' ? '87654321' : '12345678'
  for (let i = 0; i < 5; i++) assert.equal(s.verify(first, wrong).type, 'invalid')
  assert.equal(s.verify(first, code).type, 'invalid')
  s.advance(minute)
  const second = s.request()
  await flush()
  s.advance(5 * minute)
  assert.equal(s.verify(second, s.mail[1].code).type, 'invalid')
  const third = s.request()
  await flush()
  s.advance(minute)
  s.request()
  await flush()
  assert.equal(s.mail.length, 3)
  assert.equal(s.verify(third, s.mail[2].code).type, 'session')
  s.advance(8 * minute)
  await s.login()
  assert.equal(s.mail.length, 4)
})

test('wall deadlines expire codes and sessions even when the monotonic clock pauses', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const s = setup(t)
  const session = await s.login()
  assert.equal(session.expiresAt, start + sessionMs)
  const challenge = s.request('other@example.invalid')
  await flush()
  t.mock.timers.setTime(start + 5 * minute)
  assert.equal(s.verify(challenge, s.mail[1].code).type, 'invalid')
  t.mock.timers.setTime(start)
  assert.equal(s.verify(challenge, s.mail[1].code).type, 'invalid')
  t.mock.timers.setTime(session.expiresAt - 1)
  assert(s.resolve(session.token))
  t.mock.timers.setTime(session.expiresAt)
  assert(!s.resolve(session.token))
  t.mock.timers.setTime(start)
  assert(!s.resolve(session.token))
})

test('a backward wall clock cannot extend a code or session', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const s = setup(t)
  const session = await s.login()
  const challenge = s.request('other@example.invalid')
  await flush()
  t.mock.timers.setTime(start - minute)
  s.advance(5 * minute)
  assert.equal(s.verify(challenge, s.mail[1].code).type, 'invalid')
  s.advance(sessionMs - 5 * minute)
  assert(!s.resolve(session.token))
})

for (const reason of ['timeout', 'shutdown', 'sleep']) {
  test('delivery cannot activate after ' + reason, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    let signal!: AbortSignal
    let code = ''
    const s = setup(t, { deliver: async (message, cancellation) => {
      signal = cancellation
      code = message.code
      await wait
    } })
    const challenge = s.request()
    await flush()
    assert(!signal.aborted)
    if (reason === 'timeout') {
      t.mock.timers.tick(14_999)
      assert(!signal.aborted)
      t.mock.timers.tick(1)
    } else if (reason === 'shutdown') {
      s.close()
    } else {
      // The adapter can settle before the timer callback runs after wake.
      t.mock.timers.setTime(Date.now() + 15_000)
    }
    if (reason !== 'sleep') assert(signal.aborted)
    finish()
    await flush()
    assert.equal(s.verify(challenge, code).type, reason === 'shutdown' ? 'busy' : 'invalid')
  })
}

test('a late adapter cannot restore a consumed challenge, and failure never verifies', async t => {
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  const codes: string[] = []
  const s = setup(t, { deliver: async ({ code }) => {
    codes.push(code)
    if (codes.length === 1) await wait
    if (codes.length === 3) throw new Error('Private adapter diagnostic')
  } })
  const first = s.request()
  await flush()
  assert.equal(s.verify(first, codes[0]).type, 'invalid')
  s.advance(minute)
  const second = s.request()
  await flush()
  assert.equal(s.verify(second, codes[1]).type, 'session')
  finish()
  await flush()
  assert.equal(s.verify(first, codes[0]).type, 'invalid')
  s.advance(minute)
  const failed = s.request()
  await flush()
  assert.equal(s.verify(failed, codes[2]).type, 'invalid')
})

test('outstanding and total deliveries have separate hard ceilings', async t => {
  const s = setup(t)
  for (let i = 0; i < 10; i++) s.request('first' + i + '@example.invalid')
  await flush()
  assert.equal(s.mail.length, 8)
  for (let i = 0; i < 60; i++) {
    s.request('bulk' + i + '@example.invalid')
    await flush()
  }
  assert.equal(s.mail.length, 60)
  s.advance(15 * minute)
  await s.login()
  assert.equal(s.mail.length, 61)
})

test('a private file retains only verified mappings across restart and rejects a different key', async t => {
  const dir = mkdtempSync('tests/accounts/scratch-')
  try {
    const file = { key: randomBytes(32), path: dir + '/identity.sqlite' }
    const first = setup(t, { file })
    const a = await first.login()
    first.advance(minute)
    const pending = first.request()
    await flush()
    first.close()
    const bytes = readFileSync(file.path)
    for (const secret of [file.key, address, a.token, pending]) {
      assert(!bytes.includes(secret))
    }
    assert.throws(() => setup(t, { file: { ...file, key: randomBytes(32) } }), /key mismatch/)
    const second = setup(t, { file })
    try {
      assert(!second.resolve(a.token))
      assert.equal(second.verify(pending, first.mail[1].code).type, 'invalid')
      assert((await second.login()).id === a.id)
    } finally {
      second.close()
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})
