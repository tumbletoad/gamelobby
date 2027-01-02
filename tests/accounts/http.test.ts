import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { listenAccounts } from '../../relay/accounts/http'
import { accountBytes, accountPath, accountReply, opaque, sessionMs } from '../../shared/accounts'
import { accountClient } from '../../web/network/accounts'

const email = 'player@example.invalid'

test('the client tolerates a slightly fast operator clock but still bounds the expiry', t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  function parse(expiresAt: number) {
    return accountReply({ type: 'session', token: 'a'.repeat(64), expiresAt }, 200, 'verify')
  }
  assert.equal(parse(now + sessionMs + 1)?.type, 'session')
  assert.equal(parse(now + sessionMs + 120_000)?.type, 'session')
  assert(!parse(now + sessionMs + 120_001))
  assert(!parse(now))
})

test('one winner across concurrent HTTP requests, resolver sees only the operator ID', async t => {
  let code = ''
  const { origin, close, resolve } = await listenAccounts({ deliver: async message => { code = message.code } })
  t.after(close)
  async function post(input: unknown, token?: string) {
    const headers = new Headers({ Origin: origin, 'Content-Type': 'application/json' })
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const response = await fetch(origin + accountPath, { method: 'POST', headers, body: JSON.stringify(input) })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert(!response.headers.has('set-cookie') && !response.headers.has('access-control-allow-origin'))
    const reply = await response.json()
    assert(!JSON.stringify(reply).includes(email))
    return reply
  }
  const pending = await post({ type: 'request', email })
  assert.deepEqual(Object.keys(pending).sort(), ['challenge', 'type'])
  assert(opaque(pending.challenge) && code.length === 8)
  const verify = { type: 'verify', challenge: pending.challenge, code }
  const replies = await Promise.all(Array.from({ length: 8 }, () => post(verify)))
  assert.equal(replies.filter(r => r.type === 'invalid').length, 7)
  const session = replies.find(r => r.type === 'session')
  assert(opaque(session.token))
  assert.deepEqual(Object.keys(session).sort(), ['expiresAt', 'token', 'type'])
  const identity = resolve(session.token)
  assert(identity && opaque(identity.accountId) && Object.keys(identity).length === 1)
  assert.equal((await post({ type: 'status' }, session.token)).type, 'active')
  assert.equal((await post({ type: 'revoke' }, session.token)).type, 'revoked')
  assert(!resolve(session.token))
  assert.equal((await post({ type: 'status' }, session.token)).type, 'invalid')
})

test('strict origin, protocol, payload and mailbox checks run before delivery', async t => {
  let deliveries = 0
  const { origin, close } = await listenAccounts({ deliver: async () => { deliveries++ } })
  t.after(close)
  const request = { type: 'request', email }
  const headers = { 'Content-Type': 'application/json', Origin: origin }
  const body = JSON.stringify(request)
  for (const extra of [{ Host: 'attacker.invalid' }, { Origin: [origin, origin] }]) {
    const req = httpRequest(origin + accountPath, {
      method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body), ...extra }
    })
    req.end(body)
    const [response] = await once(req, 'response')
    response.resume()
    assert.equal(response.statusCode, 400)
  }
  async function reject(options: RequestInit, suffix = '') {
    const response = await fetch(origin + accountPath + suffix, { method: 'POST', headers, body, ...options })
    assert.equal(response.status, 400)
    assert((await response.text()) === '{"type":"invalid"}')
  }
  await reject({ headers: { 'Content-Type': 'application/json' } })
  await reject({ headers: { ...headers, Origin: 'null' } })
  await reject({ headers: { ...headers, Origin: origin + '.invalid' } })
  await reject({ headers: { ...headers, 'Content-Type': 'text/plain' } })
  await reject({ headers: { ...headers, Authorization: 'Bearer ' + '0'.repeat(64) } })
  await reject({ method: 'PUT' })
  await reject({}, '?unexpected')
  await reject({ body: ' '.repeat(accountBytes) + body })
  await reject({ body: '{' })
  await reject({ body: JSON.stringify({ ...request, extra: true }) })
  for (const value of [42, {}, null, 'a@b', 'a@@b.invalid', '..@b.invalid', 'x@y-.invalid', 'a@b.invalid\r\n',
    'a'.repeat(65) + '@b.invalid', 'a@' + 'x'.repeat(64) + '.invalid', 'x y@b.invalid']) {
    await reject({ body: JSON.stringify({ ...request, email: value }) })
  }
  assert.equal(deliveries, 0)
})

test('client keeps the session in memory and distinguishes an outage from revocation', async () => {
  let code = ''
  const { origin, close } = await listenAccounts({ deliver: async message => { code = message.code } })
  const client = accountClient(origin)
  try {
    assert.equal((await client.request('bad')).type, 'invalid')
    const pending = await client.request(email)
    assert(pending.type === 'pending')
    assert.deepEqual(Object.keys(pending).sort(), ['type', 'verify'])
    assert.equal((await pending.verify('oops')).type, 'invalid')
    const session = await pending.verify(code)
    assert(session.type === 'session')
    assert.deepEqual(Object.keys(session).sort(), ['eraseSettings', 'expiresAt', 'readSettings', 'revoke', 'status', 'type', 'updateSettings'])
    assert.equal((await session.readSettings()).type, 'invalid')
    assert.equal((await session.status()).type, 'active')
    assert.equal((await session.revoke()).type, 'revoked')
    assert.equal((await session.status()).type, 'invalid')
    assert.equal((await session.revoke()).type, 'revoked')
  } finally {
    await close()
  }
  assert.equal((await client.request(email)).type, 'offline')
})

test('client fails closed on redirects and inconsistent, oversized or malformed responses', async t => {
  for (const origin of ['http://localhost:8080', 'http://127.0.0.1:8080/', 'http://127.0.0.1:65536', 'https://example.invalid']) {
    assert.throws(() => accountClient(origin))
  }
  const pending = { type: 'pending', challenge: 'b'.repeat(64) }
  let reply = ''
  let status = 200
  let redirected = false
  const server = createServer((req, res) => {
    if (req.url !== accountPath) redirected = true
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Location: '/other' })
    res.end(reply)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const client = accountClient('http://127.0.0.1:' + address.port)
  for (reply of ['{', JSON.stringify({ ...pending, extra: true }), JSON.stringify({ type: 'active' }),
    ' '.repeat(accountBytes) + JSON.stringify(pending)]) {
    assert.equal((await client.request(email)).type, 'offline')
  }
  reply = JSON.stringify(pending)
  for (status of [400, 307]) assert.equal((await client.request(email)).type, 'offline')
  assert(!redirected)
  status = 200
  const handle = await client.request(email)
  assert(handle.type === 'pending')
  for (const expiresAt of [0, Date.now() + sessionMs * 2, 'never']) {
    reply = JSON.stringify({ type: 'session', token: 'a'.repeat(64), expiresAt })
    assert.equal((await handle.verify('00000000')).type, 'offline')
  }
})
