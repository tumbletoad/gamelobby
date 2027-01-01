import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:https'
import { test } from 'node:test'
import { abandonedMs, settleMs, ticketMs } from '../../relay/operator.ts'
import { handshakeMs, leaseMs, linkMs, paired, sharingExpired, sharingStopped } from '../../relay/wire.ts'
import { large, party, random, reason, relay, revision } from './operator-support.ts'

test('a visitor without an invitation gets the page and nothing about the release', async t => {
  const { http, origin } = await relay(t)
  for (const path of ['/', '/?a', '/?fbclid=x', '/?next=/catalog.json', '/app.js', '/app.css']) {
    const { status, headers } = await http(path)
    assert.equal(status, 200, path)
    assert.equal(headers['x-gamelobby-relay'], undefined)
    assert.equal((await http(path, { method: 'HEAD' })).status, 200)
    assert.equal((await http(path, { method: 'POST' })).status, 405)
  }
  for (const path of ['/catalog.json', '/catalog.json?x=1', '/files.json', large, '/play/example/solo/', '/unknown', '/game-0.mjs',
    '/routes.json', '/app.js?a', '/app.css?a', '/admit?x', '//?a', '//app.js', '/./app.js', '/%61pp.js', '/APP.js', origin + '/app.js']) {
    const { status, headers, body } = await http(path)
    assert.equal(status, 403, path)
    assert.equal(body.length, 0)
    assert.equal(headers['cache-control'], 'no-store')
    assert.equal(headers['x-gamelobby-relay'], path.startsWith('/catalog.json') ? '1' : undefined, path)
  }
  for (const host of ['localhost', '127.0.0.1', new URL(origin).host + '.', 'other.invalid']) {
    const { status, headers } = await http('/catalog.json', { headers: { Host: host } })
    assert.equal(status, 421, host)
    assert.equal(headers['x-gamelobby-relay'], '1')
  }
  assert.equal((await http('/', { headers: { 'Content-Length': '1' }, body: 'x' })).status, 400)
})

test('a release cookie opens the staged files of a live guest and never a socket', async t => {
  const { publish, seat, http, refused, redeem, greet } = await relay(t)
  const host = await publish()
  const { invite } = await host.offer()
  const { cookie: header } = await redeem(invite)
  assert.match(header, /^__Host-guest-0=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/)
  const { pass, slot } = await seat(host)
  const headers = { Cookie: pass.cookie }
  const catalog = await http('/catalog.json', { headers })
  assert.equal(catalog.status, 200)
  assert.equal(catalog.headers['x-gamelobby-relay'], '1')
  assert.equal(JSON.parse(catalog.body.toString()).revision, revision)
  assert.match(String((await http('/play/example/solo/', { headers })).headers['content-security-policy']), /sandbox allow-scripts/)
  assert.equal((await http(large, { headers })).body.length, 6_000_000)
  for (const path of ['/game-0.mjs', '/routes.json', '/catalog.json?a', large + '?x', '/play/example/solo/?x',
      '/files/..%2fgame-0.mjs', '/__proto__']) {
    assert.equal((await http(path, { headers })).status, 404, path)
    assert.equal((await http(path, { headers, method: 'HEAD' })).status, 404, path)
  }
  for (const cookie of [pass.cookie.replace('-1=', '-0='), pass.cookie.replace('guest', 'other'), pass.cookie + 'A', pass.key]) {
    assert.equal((await http('/catalog.json', { headers: { Cookie: cookie } })).status, 403)
  }
  assert.equal(await (await greet({ ticket: random() }, { headers })).closed(), 4002)
  assert.equal(await refused('/pipe', { headers }), 400)
  host.tell({ type: 'revoke', slot })
  await host.settled()
  assert.equal((await http('/catalog.json', { headers })).status, 403)
})

test('one invitation gives one seat, and both kinds of message cross in both directions', async t => {
  const { publish, seat, redeem } = await relay(t)
  const host = await publish()
  const { invite, pass, guest, pipe } = await seat(host)
  assert.equal(pass.code, party)
  assert.equal(pass.revision, revision)
  assert.equal(new Set([invite, pass.ticket, pass.key, pass.cookie.split('=')[1]]).size, 4)
  guest.send('{"type":"join"}')
  guest.send(Uint8Array.of(1, 2))
  assert.deepEqual(await pipe.next(), { data: Buffer.from('{"type":"join"}'), binary: false })
  assert.deepEqual(await pipe.next(), { data: Buffer.of(1, 2), binary: true })
  pipe.send('é')
  pipe.send(Uint8Array.of(3))
  assert.equal(await guest.text(), 'é')
  assert.deepEqual(await guest.next(), { data: Buffer.of(3), binary: true })
  const again = await redeem(invite)
  assert.deepEqual([again.status, reason(again.reply), again.cookie], [409, 'used', ''])
})

test('only the browser itself answers a Ping from the desktop', async t => {
  const { publish, seat } = await relay(t)
  const host = await publish()
  const { guest, pipe } = await seat(host, { autoPong: false })
  const nonce = Buffer.from('12345678')
  pipe.socket.ping('short')
  pipe.socket.ping(nonce)
  pipe.socket.ping('87654321')
  pipe.send('after')
  assert.equal(await guest.text(), 'after')
  assert.deepEqual(guest.pings, [nonce])
  guest.socket.pong('87654321')
  guest.send('wrong')
  assert.equal(await pipe.text(), 'wrong')
  assert.deepEqual(pipe.pongs, [])
  guest.socket.pong(nonce)
  guest.socket.pong(nonce)
  guest.send('right')
  assert.equal(await pipe.text(), 'right')
  assert.deepEqual(pipe.pongs, [nonce])
  pipe.socket.ping('87654321')
  await once(guest.socket, 'ping', { signal: AbortSignal.timeout(4000) })
  assert.equal(guest.pings.length, 2)
})

test('a responsive control link does not keep a stalled guest pipe alive', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { publish, seat, greet } = await relay(t)
  const host = await publish()
  const silent = await seat(host, { autoPong: false })
  const active = await seat(host)
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 3; i++) {
    silent.pipe.socket.ping('12345678')
    silent.guest.socket.pong('87654321')
    active.pipe.socket.ping('abcdefgh')
    await once(active.pipe.socket, 'pong', { signal: AbortSignal.timeout(4000) })
    now += 5000
    t.mock.timers.tick(5000)
    await once(host.socket, 'ping', { signal: AbortSignal.timeout(4000) })
    await host.settled()
  }
  assert.equal(await silent.pipe.closed(), 1012)
  assert.equal(await silent.guest.closed(), 1012)
  active.guest.send('uninterrupted')
  assert.equal(await active.pipe.text(), 'uninterrupted')
  const back = await greet({ key: silent.pass.key })
  const request = await host.hear('pair')
  assert(request.resume && request.slot === silent.slot)
  await host.dial(request.pair)
  assert.equal(await back.text(), paired)
})

test('guests cannot reach each other, and losing one leaves the other alone', async t => {
  const { publish, seat, http, greet, refused } = await relay(t)
  const host = await publish()
  const one = await seat(host)
  const two = await seat(host)
  // Two seats in one browser send both cookies. Each keeps its own.
  assert.notEqual(one.pass.cookie.split('=')[0], two.pass.cookie.split('=')[0])
  const both = { Cookie: one.pass.cookie + '; ' + two.pass.cookie }
  one.guest.send('one')
  two.guest.send('two')
  assert.equal(await one.pipe.text(), 'one')
  assert.equal(await two.pipe.text(), 'two')
  one.pipe.send('for one')
  two.pipe.send('for two')
  assert.equal(await one.guest.text(), 'for one')
  assert.equal(await two.guest.text(), 'for two')
  // Every secret has one use only, in one place only.
  for (const wrong of [one.pair, one.pass.key, one.pass.ticket, one.invite, two.pair]) {
    assert.equal(await refused('/pipe', { headers: { Authorization: 'Bearer ' + wrong } }), 403)
  }
  for (const message of [{ ticket: one.pass.ticket }, { ticket: one.pass.key }, { key: one.pass.ticket }, { key: one.pair }]) {
    assert.equal(await (await greet(message)).closed(), 4002)
  }
  host.tell({ type: 'revoke', slot: one.slot })
  assert.equal(await one.guest.closed(), 4002)
  assert.equal(await (await greet(one.pass)).closed(), 4002)
  assert.equal(await (await greet({ key: one.pass.key })).closed(), 4002)
  assert.equal((await http('/catalog.json', { headers: both })).status, 200)
  assert.equal((await http('/catalog.json', { headers: { Cookie: one.pass.cookie } })).status, 403)
  two.guest.send('still here')
  assert.equal(await two.pipe.text(), 'still here')
  assert.deepEqual([one.pipe.inbox, two.guest.inbox], [[], []])
})

test('a link admits one attempt at a time and works again after a failed one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { publish, admit, redeem, greet, http, refused } = await relay(t)
  const host = await publish()
  const { slot, invite } = await host.offer()
  const first = await admit(invite)
  const busy = await redeem(invite)
  assert.deepEqual([busy.status, reason(busy.reply)], [429, 'busy'])
  t.mock.timers.tick(ticketMs)
  assert.equal((await http('/catalog.json', { headers: { Cookie: first.cookie } })).status, 403)
  assert.equal(await (await greet(first)).closed(), 4002)

  // The desktop refuses the second guest, for example because the match is running.
  const second = await admit(invite)
  const guest = await greet(second)
  const { pair } = await host.hear('pair')
  const pipe = await host.dial(pair)
  assert.equal(await guest.text(), paired)
  pipe.send('in-progress')
  host.tell({ type: 'release', slot, pair })
  assert.equal(await guest.text(), 'in-progress')
  assert.equal(await guest.closed(), 1012)
  assert.equal(await (await greet({ key: second.key })).closed(), 4002)

  // The third leaves before the desktop dials. The record stays until the desktop has answered.
  const third = await greet(await admit(invite))
  const attempt = await host.hear('pair')
  third.socket.close()
  await third.closed()
  assert.equal(await refused('/pipe', { headers: { Authorization: 'Bearer ' + attempt.pair } }), 403)
  assert.equal(reason((await redeem(invite)).reply), 'busy')
  host.tell({ type: 'release', slot, pair: attempt.pair })
  await host.settled()

  // The desktop never dials for the fourth.
  const fourth = await greet(await admit(invite))
  await host.hear('pair')
  t.mock.timers.tick(handshakeMs)
  assert.equal(await fourth.closed(), 1012)
  assert.equal((await redeem(invite)).status, 200)
})

test('an unused link expires, but a guest who came in time keeps the seat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { publish, join, redeem, admit, greet } = await relay(t)
  const host = await publish()
  const unused = await host.offer()
  assert.equal(unused.ms, linkMs)
  const joined = await join(host)
  host.tell({ type: 'seated', slot: joined.slot, pair: joined.pair })
  await host.settled()
  t.mock.timers.tick(linkMs - 1)
  // This one arrives in the last moment. Its link is over before the desktop gives the seat.
  const last = await host.offer()
  t.mock.timers.tick(1)
  assert.equal((await host.hear('expired')).slot, unused.slot)
  t.mock.timers.tick(linkMs - 2)
  const guest = await greet(await admit(last.invite))
  const { pair } = await host.hear('pair')
  const pipe = await host.dial(pair)
  assert.equal(await guest.text(), paired)
  t.mock.timers.tick(1)
  assert.equal(reason((await redeem(last.invite)).reply), 'expired')
  host.tell({ type: 'seated', slot: last.slot, pair })
  pipe.send('welcome')
  assert.equal(await guest.text(), 'welcome')
  const again = await redeem(unused.invite)
  assert.deepEqual([again.status, reason(again.reply)], [410, 'expired'])
  assert.equal(reason((await redeem(joined.invite)).reply), 'used')
  joined.guest.send('playing')
  assert.equal(await joined.pipe.text(), 'playing')
})

test('a silent desktop loses the slot, because nobody knows if it gave the seat away', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { publish, join, redeem, refused } = await relay(t)
  const host = await publish()
  const { slot, guest, pair, pipe, invite } = await join(host)
  assert.equal(await refused('/pipe', { headers: { Authorization: 'Bearer ' + pair } }), 403)
  t.mock.timers.tick(settleMs)
  assert.equal((await host.hear('expired')).slot, slot)
  assert.equal(await guest.closed(), 4002)
  await pipe.closed()
  host.tell({ type: 'seated', slot, pair })
  await host.settled()
  assert.equal(reason((await redeem(invite)).reply), 'expired')
})

test('a guest returns to the same seat, and only a new seat replaces the old stream', async t => {
  const { publish, seat, greet } = await relay(t)
  const host = await publish()
  const { slot, pass, guest, pipe, pair } = await seat(host)

  const failed = await greet({ key: pass.key })
  const attempt = await host.hear('pair')
  assert.equal(attempt.resume, true)
  assert.notEqual(attempt.pair, pair)
  assert.equal(await (await greet({ key: pass.key })).closed(), 1013) // Also gives up the attempt before it.
  assert.equal(await failed.closed(), 1012)
  host.tell({ type: 'release', slot, pair: attempt.pair })
  guest.send('old stream')
  assert.equal(await pipe.text(), 'old stream')

  const back = await greet({ key: pass.key })
  const next = await host.hear('pair')
  const fresh = await host.dial(next.pair)
  assert.equal(await back.text(), paired)
  guest.send('until the seat moves')
  assert.equal(await pipe.text(), 'until the seat moves')
  host.tell({ type: 'seated', slot, pair: next.pair })
  assert.equal(await guest.closed(), 1012)
  assert.equal(await pipe.closed(), 1012)
  // Late words about earlier pairs change nothing.
  for (const type of ['release', 'seated'] as const) {
    for (const old of [pair, attempt.pair, next.pair]) host.tell({ type, slot, pair: old })
  }
  await host.settled()
  back.send('new stream')
  assert.equal(await fresh.text(), 'new stream')
})

test('a stream can fail before the news of its seat arrives', async t => {
  const { publish, join, greet, redeem } = await relay(t)
  const host = await publish()
  const { slot, pass, guest, pipe, pair, invite } = await join(host)
  guest.socket.terminate()
  assert.equal(await pipe.closed(), 1012)
  assert.equal(await (await greet({ key: pass.key })).closed(), 1013)
  assert.equal(reason((await redeem(invite)).reply), 'busy')
  host.tell({ type: 'seated', slot, pair })
  await host.settled()
  const back = await greet({ key: pass.key })
  const next = await host.hear('pair')
  assert.equal(next.resume, true)
  await host.dial(next.pair)
  assert.equal(await back.text(), paired)
})

test('a seat without a stream ends even if the desktop forgets it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { publish, seat, http, redeem, greet } = await relay(t)
  const host = await publish()
  const { slot, guest, pipe, pass, invite } = await seat(host)
  guest.socket.close()
  assert.equal(await pipe.closed(), 1000)
  await host.settled()
  t.mock.timers.tick(abandonedMs - 1)
  assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 200)
  t.mock.timers.tick(1)
  assert.equal((await host.hear('expired')).slot, slot)
  assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 403)
  assert.equal(await (await greet({ key: pass.key })).closed(), 4002)
  assert.equal(reason((await redeem(invite)).reply), 'used')
})

test('each close code keeps its meaning only from the side that can mean it', async t => {
  const { publish, seat } = await relay(t, 32)
  const host = await publish()
  for (const [sent, received] of [[1000, 1000], [1001, 1001], [1008, 1008], [1009, 1009], [1011, 1012], [1012, 1012],
    [4001, 1012], [4002, 1012], [sharingExpired, 1012], [sharingStopped, 1012], [3000, 1012]]) {
    const { guest, pipe } = await seat(host)
    guest.socket.close(sent, 'private')
    assert.equal(await pipe.closed(), received, 'guest ' + sent)
  }
  for (const [sent, received] of [[1000, 1000], [1001, 1012], [1008, 1008], [1009, 1009], [1011, 1012],
    [4001, 4001], [4002, 4002], [sharingExpired, sharingExpired], [sharingStopped, sharingStopped], [3000, 1012]]) {
    const { guest, pipe } = await seat(host)
    let words = ''
    guest.socket.once('close', (_, reason) => { words = reason.toString() })
    pipe.socket.close(sent, 'private')
    assert.equal(await guest.closed(), received, 'desktop ' + sent)
    assert.equal(words, '')
  }
  const lost = await seat(host)
  lost.pipe.socket.terminate()
  assert.equal(await lost.guest.closed(), 1012)
})

test('a removed guest still hears why when the revocation overtakes the message', async t => {
  const { publish, seat } = await relay(t)
  const host = await publish()
  const { slot, guest, pipe } = await seat(host)
  // The desktop reads nothing here until the operator has surely handled the revocation.
  pipe.socket.pause()
  host.tell({ type: 'revoke', slot })
  await host.settled()
  guest.send('ignored')
  pipe.send('removed')
  assert.equal(await guest.text(), 'removed')
  pipe.socket.resume()
  assert.equal(await guest.closed(), 4002)
  await pipe.closed()
  assert.deepEqual(pipe.inbox, [])
})

test('only an enrolled desktop with this release can publish, one at a time', async t => {
  const { publish, desktop, refused, key, origin, redeem } = await relay(t)
  const authorization = 'Bearer ' + key
  assert.equal(await refused('/publish'), 401)
  for (const value of ['Bearer ' + random(), 'Basic ' + key, 'Bearer ' + key + 'A', key]) {
    assert([401, 403].includes(await refused('/publish', { headers: { Authorization: value } })))
  }
  for (const headers of [{ Origin: origin }, { Cookie: 'a=b' }, { 'X-Forwarded-Host': 'other.invalid' }, { Forwarded: 'for=1' },
    { 'Sec-WebSocket-Protocol': 'relay' }] as Record<string, string>[]) {
    assert.equal(await refused('/publish', { headers: { Authorization: authorization, ...headers } }), 400)
  }
  assert.equal(await refused('/publish', { headers: { Authorization: authorization, Host: 'other.invalid' } }), 421)
  for (const path of ['/publish?a', '/publish/', '/ws', '/', '/pipe?pair=a', '/guest', '/guest?revision=short', '/guest?a=b&revision=' + revision]) {
    assert.equal(await refused(path, { headers: { Authorization: authorization } }), 404, path)
  }

  const old = await desktop()
  old.tell({ type: 'publish', code: party, revision: 'o'.repeat(64) })
  assert.equal(await old.closed(), 4001)

  const host = await publish()
  assert.equal(await refused('/publish', { headers: { Authorization: authorization } }), 409)
  host.socket.terminate()
  await host.closed()

  for (const words of ['{', 'null', '{"type":"publish"}', '{"type":"renew"}', JSON.stringify({ type: 'offer', slot: random() }),
    ' '.repeat(1025), Uint8Array.of(1)]) {
    const wrong = await desktop()
    wrong.send(words)
    assert([1008, 1009].includes((await wrong.closed())!))
  }
  const twice = await publish()
  const { invite, slot } = await twice.offer()
  twice.tell({ type: 'offer', slot })
  assert.equal(await twice.closed(), 1008)
  assert.equal(reason((await redeem(invite)).reply), 'expired')
})

test('a guest needs the exact origin and release, and speaks only after the desktop is there', async t => {
  const { publish, refused, open, visit, origin, admit, greet, http, redeem } = await relay(t)
  const path = '/guest?revision=' + revision
  assert.equal(await refused(path), 403)
  for (const from of ['null', 'https://other.invalid', origin + '/', origin.replace('https', 'http')]) {
    assert.equal(await refused(path, { origin: from }), 403)
  }
  assert.equal(await refused(path, { origin, headers: { Authorization: 'Bearer ' + random() } }), 403)
  assert.equal(await refused(path, { origin, headers: { 'Sec-WebSocket-Protocol': 'a' } }), 400)
  assert.equal(await (await open('/guest?revision=' + 'o'.repeat(64), { origin })).closed(), 4001)
  for (const words of ['{', '{"type":"join"}', Uint8Array.of(1), ' '.repeat(2000)]) {
    const guest = await visit()
    guest.send(words)
    assert.equal(await guest.closed(), 1008)
  }

  const host = await publish()
  const { slot, invite } = await host.offer()
  const eager = await greet(await admit(invite))
  const { pair } = await host.hear('pair')
  eager.send('{"type":"join"}')
  assert.equal(await eager.closed(), 1008)
  assert.equal(await refused('/pipe', { headers: { Authorization: 'Bearer ' + pair } }), 403)
  host.tell({ type: 'release', slot, pair })
  await host.settled()

  const headers = { Origin: origin, 'Content-Type': 'application/json' }
  const body = JSON.stringify({ invite, revision })
  const admission = (more: Record<string, string>, text = body, method = 'POST') =>
    http('/admit', { method, headers: { ...headers, ...more }, body: text }).then(({ status }) => status)
  assert.equal(await admission({}, undefined, 'GET'), 405)
  assert.equal(await admission({ Origin: 'https://other.invalid' }), 403)
  assert.equal(await admission({ 'Sec-Fetch-Site': 'cross-site' }), 403)
  assert.equal(await admission({ 'Content-Type': 'text/plain' }), 415)
  for (const text of ['', '{}', `{"invite":"${invite}","more":1}`, `["${invite}"]`, '{"invite":7}']) {
    assert.equal(await admission({}, text), 400, text)
  }
  await assert.rejects(admission({}, ' '.repeat(1025)))
  assert.equal(reason((await redeem(random())).reply), 'expired')
  assert.equal(await admission({}), 200)
})

test('a stale or unstamped page cannot claim the invitation before a refresh', async t => {
  const { publish, origin, http, redeem } = await relay(t)
  const host = await publish()
  const { invite } = await host.offer()
  for (const body of [JSON.stringify({ invite }), JSON.stringify({ invite, revision: 's'.repeat(64) })]) {
    const result = await http('/admit', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body
    })
    assert.equal(result.status, 409)
    assert.equal(result.headers['set-cookie'], undefined)
    assert.deepEqual(JSON.parse(result.body.toString()), { ok: false, reason: 'version' })
  }
  const allowed = await redeem(invite)
  assert.equal(reason(allowed.reply), 'ok')
  assert.equal(allowed.reply.ok && allowed.reply.revision, revision)
})

test('renewing keeps every guest and its files, but no unused link', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { publish, seat, http } = await relay(t)
  const host = await publish()
  const { guest, pipe, pass } = await seat(host)
  t.mock.timers.tick(leaseMs - linkMs / 2)
  const { slot } = await host.offer()
  host.tell({ type: 'renew' })
  assert.equal((await host.hear('renewed')).ms, leaseMs)
  t.mock.timers.tick(linkMs)
  assert.equal((await host.hear('expired')).slot, slot)
  t.mock.timers.tick(leaseMs - linkMs - 1)
  assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 200)
  guest.send('second lease')
  assert.equal(await pipe.text(), 'second lease')
  t.mock.timers.tick(1)
  assert.equal(await guest.closed(), sharingExpired)
  assert.equal(await pipe.closed(), sharingExpired)
  assert.equal(await host.closed(), sharingExpired)
  assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 403)
})

for (const [how, code] of [['stops', sharingStopped], ['disappears', 4002]] as const) {
  test(`nothing outlives a desktop that ${how}, not even a running download`, async t => {
    const { publish, seat, greet, redeem, http, agent, origin } = await relay(t)
    const host = await publish()
    const { invite } = await host.offer()
    const { guest, pipe, pass } = await seat(host)
    const download = request(origin, { agent, path: large, headers: { Cookie: pass.cookie } }).end()
    const [res] = await once(download, 'response')
    res.pause()
    const cut = once(res, 'error', { signal: AbortSignal.timeout(4000) })
    if (code === sharingStopped) host.socket.close(code)
    else host.socket.terminate()
    assert.equal(await guest.closed(), code)
    await pipe.closed()
    res.resume()
    assert.equal((await cut)[0].code, 'ECONNRESET')
    assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 403)
    assert.equal(reason((await redeem(invite)).reply), 'expired')
    // A later lease starts empty.
    await publish()
    assert.equal(reason((await redeem(invite)).reply), 'expired')
    assert.equal(await (await greet({ key: pass.key })).closed(), 4002)
    assert.equal((await http('/catalog.json', { headers: { Cookie: pass.cookie } })).status, 403)
  })
}

test('a desktop that no longer answers loses its lease', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { publish, seat } = await relay(t)
  const host = await publish({ autoPong: false })
  const { guest } = await seat(host)
  t.mock.timers.tick(5000)
  await once(host.socket, 'ping', { signal: AbortSignal.timeout(4000) })
  t.mock.timers.tick(5000)
  assert.equal(await guest.closed(), 4002)
  assert.equal(await host.closed(), 1006)
})
