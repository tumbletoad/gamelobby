import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, request, type OutgoingHttpHeaders } from 'node:http'
import { test, type TestContext } from 'node:test'
import { Script } from 'node:vm'
import { createAccessPages } from '../../relay/access/service'
import { terminalAccounts } from '../../relay/accounts/http'
import { createAccounts } from '../../relay/accounts/service'
import type { ServerListing } from '../../shared/directory'

const server: ServerListing = {
  id: 'a'.repeat(32), name: 'Server aaaaaa', gameId: 'example', mapId: 'yard', version: '1',
  players: 1, places: 4, space: 63, spectators: 0, accountsOnly: false, password: true
}
const email = 'visitor@example.invalid'
const password = '  synthetic 🔒  '
const key = () => randomBytes(32).toString('hex')
type Issue = Parameters<ReturnType<typeof createAccessPages>['issue']>[0]
type Check = Parameters<Issue['approve']>[2]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function local(t: TestContext, withAccounts: boolean | 'terminal' = true, clock?: () => number) {
  const mail: string[] = []
  const accounts = withAccounts === 'terminal'
    ? terminalAccounts({ games: [], fields: {} }, code => mail.push(code))
    : createAccounts({ clock, deliver: async message => { mail.push(message.code) } })
  const secrets = [email, password]
  const http = createServer()
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  assert(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const pages = createAccessPages({ origin, accounts: withAccounts ? {
    ...(withAccounts === 'terminal' && { terminal: true }),
    handle(input, token) {
      const result = accounts.handle(input, token)
      if (result.type === 'session') secrets.push(result.token)
      if (result.type === 'pending') secrets.push(result.challenge)
      return result
    }
  } : undefined })
  http.on('request', pages.handle)
  t.after(async () => {
    pages.close()
    accounts.close()
    const done = once(http, 'close')
    http.close()
    http.closeAllConnections()
    await done
  })

  async function post(input: unknown, status = 200, headers: Record<string, string> = {}) {
    const response = await fetch(origin + '/access', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input)
    })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert(!response.headers.has('access-control-allow-origin') && !response.headers.has('set-cookie'))
    const body = await response.text()
    for (const secret of [...secrets, ...mail]) assert(!body.includes(secret))
    if (status !== 200) assert.equal(body, '{}')
    return JSON.parse(body)
  }

  const issue = (options: Partial<Issue> = {}) => pages.issue({
    server, signal: new AbortController().signal, choice: 'play', approve: async () => true, ...options
  })
  async function open(options: Partial<Issue> = {}) {
    const challenge = issue(options)
    assert(challenge && /^[\w-]{43}$/.test(challenge))
    const tab = key()
    secrets.push(challenge, tab)
    const prompt = await post({ open: challenge, tab })
    const send = (step: string, turn: number, value: string, status = 200) => post({ tab, step, turn, value }, status)
    return { tab, challenge, prompt, send }
  }
  return { pages, origin, post, open, issue, mail, accounts }
}

test('only canonical loopback origins and the static isolated document', async t => {
  for (const origin of ['http://localhost:9000', 'http://127.0.0.1:8080/', 'http://127.0.0.1:0',
    'https://127.0.0.1:444', 'http://127.0.0.1:9000@other.invalid']) {
    assert.throws(() => createAccessPages({ origin }))
  }
  const { origin, issue, pages } = await local(t, false)
  assert(!issue({ server: { ...server, accountsOnly: true } }))
  assert(!issue({ server: { ...server, password: false } }))
  assert(!issue({ server: { ...server, name: '</script><img src=x>' } }))
  assert(!issue({ choice: 'pass' as 'play' }))
  const challenge = issue()
  assert(challenge)
  const response = await fetch(origin + '/access#' + challenge)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const policy = response.headers.get('content-security-policy')!
  const body = await response.text()
  assert(!body.includes(challenge) && !body.includes(server.name))
  assert.match(body, /history\.replaceState[\s\S]*fetch\(/)
  pages.close()
  const busy = await fetch(origin + '/access')
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get('content-security-policy'), policy)
  const index = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')
  const icon = index.match(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]+">/)?.[0]
  assert(icon)
  const scripts = new Set<string>()
  const styles = new Set<string>()
  for (const document of [body, await busy.text()]) {
    assert.deepEqual(document.match(/<link\b[^>]*>/g), [icon])
    // The embedded SVG includes its XML namespace.
    assert.doesNotMatch(document.replace(icon, ''), /innerHTML|localStorage|sessionStorage|document\.cookie|console\.|https?:\/\//)
    for (const tag of ['script', 'style']) {
      const source = document.split('<' + tag + '>')[1].split('</' + tag + '>')[0]
      if (tag === 'script') new Script(source)
      const hashes = tag === 'script' ? scripts : styles
      hashes.add("'sha256-" + createHash('sha256').update(source).digest('base64') + "'")
    }
  }
  assert.deepEqual(policy.split('; ').sort(), [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
    "connect-src 'self'", 'img-src data:', 'script-src ' + [...scripts].join(' '), 'style-src ' + [...styles].join(' ')
  ].sort())
})

test('the served reply parser accepts only bounded, continuous steps and explicit final approval', async t => {
  const { origin, issue } = await local(t)
  const body = await (await fetch(origin + '/access')).text()
  const source = body.split('<script>')[1].split('</script>')[0]
  // Run only the wire parser in Node. Do not start the page.
  const parse = new Script(source + '\nreadReply').runInNewContext({
    location: { hash: '' }, history: { replaceState() {} }, addEventListener() {}
  })
  const response = (data: unknown, status = 200) => {
    const body = JSON.stringify(data)
    return new Response(body, {
      status, headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }
    })
  }
  const start = await parse(await fetch(origin + '/access', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ open: issue({ server: { ...server, accountsOnly: true } }), tab: key() })
  }), undefined, 0)
  assert.equal(start.step, 'email')
  const code = { ...start, step: 'code', turn: 2 }
  const pass = { ...code, step: 'password', turn: 3 }
  const approved = { step: 'approved' }
  assert.deepEqual(await parse(response(code), start, 0), code)
  assert.deepEqual(await parse(response(pass), code, 0), pass)
  assert.deepEqual(await parse(response(approved), pass, 0), approved)
  assert.deepEqual(await parse(response(approved), { ...code, password: false }, 0), approved)
  const full = { ...pass, step: 'full', turn: 4, remaining: 29_000 }
  const waiting = { ...full, step: 'reconnecting', turn: 5 }
  assert.deepEqual(await parse(response(full), pass, 0), full)
  assert.deepEqual(await parse(response(waiting), full, 0), waiting)
  assert.deepEqual(await parse(response(approved), waiting, 0), approved)
  assert(!await parse(response({ ...full, remaining: 31_000 }), pass, 0))
  assert(!await parse(response({ ...full, turn: 3 }), code, 0))
  assert(!await parse(response({ ...waiting, step: 'password', retry: true }), full, 0))
  assert(!await parse(response({ ...waiting, retry: true }), full, 0))
  const changed = { reason: 'changed' }
  assert.deepEqual(await parse(response(changed, 410), pass, 0), changed)
  assert(!await parse(response(changed, 410), undefined, 0))
  assert(!await parse(response({ reason: 'unknown' }, 410), pass, 0))
  assert(!await parse(response({ ...changed, extra: true }, 410), pass, 0))
  assert(!await parse(response(approved, 410), pass, 0))
  assert(!await parse(response(changed), pass, 0))
  const retry = { ...code, retry: true, turn: 3 }
  assert.deepEqual(await parse(response(retry), code, 3), retry)
  assert(!await parse(response(retry), code, 4))
  for (const data of [null, [], approved, { ...start, step: 'code' }, { ...start, name: 'Other' },
    { ...start, step: 'password', password: false }, { ...start, choice: 'pass' }, { ...start, retry: true }]) {
    assert(!await parse(response(data), undefined, 0))
  }
  for (const changes of [{ name: 'Server bbbbbb' }, { choice: 'watch' }, { password: false }, { turn: 1 },
    { remaining: 90_001 }, { remaining: 0 }, { remaining: 1.5 }, { step: 'password' }, { retry: 'false' }, { extra: 1 }]) {
    assert(!await parse(response({ ...code, ...changes }), start, 0))
  }
  assert(!await parse(response(approved), code, 0))
  assert(!await parse(response({ ...approved, extra: true }), pass, 0))
  assert(!await parse(response(approved, 201), pass, 0))
  const malformed = new Response('{', { headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } })
  assert.equal(await parse(malformed, pass, 0), undefined)
  const oversized = response(approved)
  oversized.headers.set('content-length', '1025')
  assert(!await parse(oversized, pass, 0))
})

test('checks host, method, origin, framing, size and UTF-8 before consuming a link', async t => {
  const { origin, issue, post } = await local(t)
  const input = { open: issue(), tab: key() }
  async function refused(headers: OutgoingHttpHeaders, body = Buffer.from(JSON.stringify(input)),
    path = '/access', method = 'POST') {
    const req = request(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers } })
    req.end(body)
    const [res] = await once(req, 'response')
    assert.equal(res.statusCode, 400)
    assert(!res.headers['access-control-allow-origin'])
    res.resume()
  }
  await refused({ host: 'localhost' })
  await refused({ origin: 'null' })
  await refused({ Origin: [origin, origin] })
  await refused({ 'content-type': 'text/plain' })
  await refused({ 'content-encoding': 'gzip' })
  await refused({ 'transfer-encoding': 'chunked' })
  await refused({ Authorization: 'Bearer test' })
  await refused({}, Buffer.alloc(1025))
  await refused({}, Buffer.from([34, 255, 34]))
  await refused({}, undefined, '/access?x')
  await refused({}, undefined, '/accounts')
  await refused({}, undefined, '/access', 'OPTIONS')
  await post(null, 400)
  assert.equal((await post(input)).step, 'password')
})

test('ambient loopback cookies carry no authority and do not block a visit', async t => {
  const { origin, post, issue } = await local(t, false)
  const cookie = { Cookie: 'unrelated=synthetic' }
  const page = await fetch(origin + '/access', { headers: cookie })
  assert.equal(page.status, 200)
  assert(!page.headers.has('set-cookie') && !(await page.text()).includes(cookie.Cookie))
  const rejected = await fetch(origin + '/access', { headers: { ...cookie, Authorization: 'Bearer test' } })
  assert.equal(rejected.status, 400)
  const tab = key()
  const open = issue({ approve: async (account, value) => account === undefined && value === password })
  await post({ open, tab }, 400, { ...cookie, Origin: 'null' })
  await post({ open, tab }, 200, cookie)
  const attempt = { step: 'password', value: password, turn: 1, tab }
  await post({ ...attempt, tab: key() }, 410, cookie)
  await post(attempt, 400, { ...cookie, Authorization: 'Bearer test' })
  assert.deepEqual(await post(attempt, 200, cookie), { step: 'approved' })
})

test('one claim and a fixed role, no extra fields, stale submissions or duplicate approvals', async t => {
  const { open, post } = await local(t, false)
  const attempts: unknown[] = []
  const { prompt, tab, challenge, send } = await open({ choice: 'watch', approve: async (account, value) => {
    attempts.push([account, value])
    return value === password
  } })
  assert.equal(prompt.choice, 'watch')
  assert.equal(prompt.name, server.name)
  assert.equal(prompt.step, 'password')
  await post({ open: challenge, tab: key() }, 410)
  const input = { tab, step: 'password', turn: 1, value: password }
  await post({ ...input, tab: key() }, 410)
  await post({ ...input, choice: 'play' }, 400)
  await post({ ...input, account: key() }, 400)
  assert.equal((await send('password', 1, 'wrong')).retry, true)
  await post(input, 409)
  assert.deepEqual(await send('password', 2, password), { step: 'approved' })
  await send('password', 2, password, 410)
  assert.deepEqual(attempts, [[undefined, 'wrong'], [undefined, password]])
})

test('waiting on a place never collects another password or extends the first approval', async t => {
  const { open } = await local(t, false)
  const values: (string | undefined)[] = []
  const checks: Check[] = []
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { send } = await open({ approve: async (_account, value, check) => {
    values.push(value)
    checks.push(check)
    return 'full' as const
  } })
  const full = await send('password', 1, password)
  assert.equal(full.step, 'full')
  assert(full.remaining <= 30_000)
  t.mock.timers.tick(22_000)
  const again = await send('full', 2, '')
  assert(again.remaining <= 8_000)
  t.mock.timers.tick(8_001)
  await send('full', 3, '', 410)
  assert.deepEqual(values, [password, undefined])
  assert(checks.every(check => !check.current() && check.signal.aborted))
})

test('a visit waiting on the host still respects the original link deadline and revokes its account', async t => {
  const { open, accounts, mail } = await local(t)
  let token: string | undefined
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { send } = await open({ server: { ...server, accountsOnly: true, password: false },
    approve: async account => {
      token = account
      return 'reconnecting' as const
    } })
  await send('email', 1, email)
  t.mock.timers.tick(85_000)
  const wait = await send('code', 2, mail[0])
  assert.equal(wait.step, 'reconnecting')
  assert(wait.remaining > 0 && wait.remaining <= 5_000)
  assert(accounts.resolve(token))
  t.mock.timers.tick(5_001)
  await send('reconnecting', 3, '', 410)
  assert(!accounts.resolve(token))
})

test('sign-in alone approves once, with a resolvable private session and no password', async t => {
  const { open, accounts, mail } = await local(t)
  let token: string | undefined
  const { prompt, send } = await open({ server: { ...server, password: false, accountsOnly: true },
    approve: async (account, value) => {
      assert.equal(value, undefined)
      token = account
      return true
    } })
  assert.equal(prompt.step, 'email')
  await send('code', 1, '00000000', 409)
  assert.equal((await send('email', 1, email)).step, 'code')
  await send('email', 1, email, 409)
  assert.equal(mail.length, 1)
  const wrong = mail[0] === '00000000' ? '11111111' : '00000000'
  assert.equal((await send('code', 2, wrong)).retry, true)
  assert.deepEqual(await send('code', 3, mail[0]), { step: 'approved' })
  assert(accounts.resolve(token))
  await send('code', 3, mail[0], 410)
})

test('a well-formed address outside the trial domain can be corrected on the same visit', async t => {
  const { open, mail } = await local(t, 'terminal')
  const { send } = await open({ server: { ...server, password: false, accountsOnly: true } })
  const retry = await send('email', 1, email)
  assert(retry.step === 'email' && retry.turn === 2 && retry.retry)
  assert.equal(mail.length, 0)
  assert.equal((await send('email', 2, 'visitor@EXAMPLE.TEST')).step, 'code')
  assert.equal(mail.length, 1)
  assert.deepEqual(await send('code', 3, mail[0]), { step: 'approved' })
})

test('reopening after a closed visit gives the same code prompt through both delivery limits', async t => {
  let now = 0
  const { open, mail } = await local(t, true, () => now)
  const protectedServer = { ...server, accountsOnly: true, password: false }
  for (const [time, sent] of [[0, 1], [59_999, 1], [60_000, 2], [120_000, 3], [180_000, 3], [900_000, 4]]) {
    now = time
    const controller = new AbortController()
    const { send } = await open({ server: protectedServer, signal: controller.signal })
    const { remaining, ...prompt } = await send('email', 1, email)
    assert.deepEqual(prompt, { name: server.name, password: false, choice: 'play', step: 'code', turn: 2, retry: false })
    assert(remaining > 0 && remaining <= 90_000)
    assert.equal(mail.length, sent)
    if (time === 59_999 || time === 180_000) assert.equal((await send('code', 2, mail.at(-1)!)).retry, true)
    if (time === 900_000) assert.equal((await send('code', 2, mail.at(-1)!)).step, 'approved')
    controller.abort()
  }
})

test('both checks are required and password retries reuse only this visit’s verified session', async t => {
  const { open, mail, accounts } = await local(t)
  const tokens: (string | undefined)[] = []
  const { send } = await open({ server: { ...server, accountsOnly: true }, approve: async account => {
    tokens.push(account)
    return false
  } })
  await send('password', 1, password, 409)
  await send('email', 1, email)
  await send('password', 2, password, 409)
  assert.equal((await send('code', 2, mail[0])).step, 'password')
  await send('code', 2, mail[0], 409)
  await send('password', 3, 'wrong')
  assert(accounts.resolve(tokens[0]))
  await send('password', 4, 'wrong')
  await send('password', 5, 'wrong', 403)
  assert.deepEqual(tokens, Array(3).fill(tokens[0]))
  assert(!accounts.resolve(tokens[0]))
  await send('password', 6, password, 410)
})

test('verification is scoped to one tab and an expired approval revokes its session', async t => {
  const { open, mail, accounts } = await local(t)
  let token: string | undefined
  const options = { server: { ...server, accountsOnly: true }, approve: async (account?: string) => {
    token = account
    const now = Date.now()
    t.mock.method(Date, 'now', () => now + 90_000)
    return true
  } }
  const first = await open(options)
  const second = await open(options)
  await first.send('email', 1, email)
  await first.send('code', 2, mail[0])
  await second.send('password', 3, password, 409)
  await first.send('password', 3, password, 410)
  assert(token && !accounts.resolve(token))
})

test('bounds email, code and malformed password attempts without invoking approval', async t => {
  const { open, mail } = await local(t)
  let calls = 0
  const approve = async () => { calls++; return false }
  const invalid = await open({ server: { ...server, accountsOnly: true }, approve })
  for (let turn = 1; turn <= 3; turn++) await invalid.send('email', turn, 'missing-domain', turn === 3 ? 403 : 200)
  await invalid.send('email', 4, email, 410)
  assert.equal(mail.length, 0)
  const first = await open({ server: { ...server, accountsOnly: true }, approve })
  await first.send('email', 1, email)
  const wrong = mail[0] === '12345678' ? '87654321' : '12345678'
  for (let turn = 2; turn <= 6; turn++) await first.send('code', turn, wrong, turn === 6 ? 403 : 200)
  await first.send('code', 7, mail[0], 410)
  const second = await open({ approve })
  await second.send('password', 1, '')
  await second.send('password', 2, '\ud800')
  await second.send('password', 3, 'a'.repeat(129), 403)
  assert.equal(calls, 0)
})

test('cancelling during approval immediately ends the response and discards a late result', async t => {
  const { open, issue, pages } = await local(t)
  const controller = new AbortController()
  const entered = deferred<Check>()
  const approval = deferred<boolean>()
  let calls = 0
  const { send } = await open({ signal: controller.signal, approve: (_account, _password, check) => {
    calls++
    entered.resolve(check)
    return approval.promise
  } })
  const reading = send('password', 1, password, 410)
  const check = await entered.promise
  assert(check.current())
  await send('password', 1, password, 409)
  controller.abort(email) // Private cancellation details must stay out of the reply.
  assert(check.signal.aborted && !check.current())
  await reading
  approval.resolve(true)
  await send('password', 1, password, 410)
  assert.equal(calls, 1)
  assert(!issue({ signal: controller.signal }))
  const failed = deferred<Check>()
  const next = await open({ approve: async (_account, _password, check) => {
    failed.resolve(check)
    throw new Error(password)
  } })
  await next.send('password', 1, password, 503)
  assert((await failed.promise).signal.aborted)
  await next.send('password', 1, password, 410)
  pages.close()
  assert(!issue())
})

for (const reason of ['wall expiry', 'elapsed expiry', 'shutdown', 'tab disconnect']) {
  test(reason + ' prevents an asynchronous operator commit', { timeout: 5000 }, async t => {
    const { open, pages, origin } = await local(t)
    const entered = deferred<Check>()
    const proceed = deferred<void>()
    const done = deferred<void>()
    let commits = 0
    const { tab } = await open({ approve: async (_account, _password, check) => {
      entered.resolve(check)
      await proceed.promise
      if (check.current()) commits++
      done.resolve()
      return true
    } })
    const req = request(origin + '/access', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }
    })
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.once('response', res => { res.resume(); resolve(res.statusCode) })
      req.once('error', error => reason === 'tab disconnect' ? resolve(undefined) : reject(error))
    })
    req.end(JSON.stringify({ tab, step: 'password', turn: 1, value: password }))
    const check = await entered.promise
    assert(check.current() && !check.signal.aborted)
    if (reason === 'tab disconnect') {
      const aborted = once(check.signal, 'abort')
      req.destroy()
      await aborted
    } else if (reason === 'shutdown') {
      pages.close()
      assert(check.signal.aborted)
    } else {
      const clock = reason === 'wall expiry' ? Date : performance
      const late = clock.now() + 90_000
      t.mock.method(clock, 'now', () => late)
    }
    proceed.resolve()
    await done.promise
    assert.equal(commits, 0)
    assert(check.signal.aborted && !check.current())
    assert.equal(await status, reason === 'tab disconnect' ? undefined : 410)
  })
}

test('one cancellation signal spans retries, but a check is only current for its own attempt', async t => {
  const { open, pages } = await local(t)
  const checks: Check[] = []
  const { send } = await open({ approve: async (_account, _password, check) => {
    assert(check.current() && !checks.some(prior => prior.current()))
    checks.push(check)
    return checks.length === 2
  } })
  await send('password', 1, 'wrong')
  assert(!checks[0].current() && !checks[0].signal.aborted)
  assert.equal((await send('password', 2, password)).step, 'approved')
  pages.close()
  assert.equal(checks[0].signal, checks[1].signal)
  assert(!checks[1].current() && !checks[1].signal.aborted)
})

test('the first clock to reach 90 seconds ends the visit', async t => {
  const { open } = await local(t)
  const wall = await open()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 90_001)
  await wall.send('password', 1, password, 410)
  const steady = await open()
  const elapsed = performance.now()
  t.mock.method(performance, 'now', () => elapsed + 90_001)
  await steady.send('password', 1, password, 410)
})

test('foreign POSTs and page views cannot spend the budget for a valid submission', async t => {
  const { open, origin, post } = await local(t)
  const { send } = await open()
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 256; i++) {
    await post({}, 400, { Origin: 'null' })
    const page = await fetch(origin + '/access')
    assert.equal(page.status, 200)
    await page.arrayBuffer()
  }
  const busy = await fetch(origin + '/access')
  assert.equal(busy.status, 429)
  await busy.arrayBuffer()
  assert.equal((await send('password', 1, password)).step, 'approved')
})

test('bounds open visits and concurrent operator work across separate tabs', async t => {
  const { issue, open, post, origin } = await local(t)
  const hold = deferred<boolean>()
  const full = deferred<void>()
  let count = 0
  const requests = []
  for (let i = 0; i < 16; i++) {
    const { send } = await open({ approve: () => {
      if (++count === 16) full.resolve()
      return hold.promise
    } })
    requests.push(send('password', 1, password))
  }
  await full.promise
  for (let i = 16; i < 64; i++) assert(issue())
  assert(!issue())
  await post({}, 429)
  const busy = await fetch(origin + '/access')
  assert.equal(busy.status, 429)
  assert.match(await busy.text(), /operator is busy/)
  hold.resolve(true)
  await Promise.all(requests)
  assert.equal(count, 16)
})
