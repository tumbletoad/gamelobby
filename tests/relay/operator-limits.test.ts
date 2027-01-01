import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { ServerResponse } from 'node:http'
import { request } from 'node:https'
import { connect as connectTCP, type AddressInfo, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { connect as connectTLS } from 'node:tls'
import { WebSocket } from 'ws'
import { budget, downloadBudget, household, trackSources } from '../../relay/operator-limits.ts'
import { Pair } from '../../relay/operator-pair.ts'
import { readSettings } from '../../relay/operator-settings.ts'
import { listenRelay, SetupError } from '../../relay/service.ts'
import { paired } from '../../relay/wire.ts'
import { preloadHeader } from '../../shared/package.ts'
import { guestLimit, inputLimit } from '../../shared/protocol.ts'
import { large, random, reason, relay, release, tls } from './operator-support.ts'

test('a budget refills with time, holds at its burst and charges nothing for a refusal', t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const allow = budget(10, 20)
  assert(allow(20))
  assert(!allow())
  now += 500
  assert(!allow(6))
  assert(allow(5))
  now += 60_000
  assert(!allow(21))
  assert(allow(20))
})

test('one seat pays for both file count and bytes, and never for a failed reservation', t => {
  // One request refills in exactly 10 ms. Keep both ends on integer milliseconds.
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  for (const [routes, burst] of [[6, 1000], [512, 1536], [1_000_000, 4096]]) {
    const allow = downloadBudget(1_000_000, routes)
    assert(!allow(3_000_001)) // Short on bytes. Keep the last request.
    for (let i = 0; i < burst; i++) assert(allow(0))
    assert(!allow(1_000_000)) // Short on requests. Keep the bytes.
    now += 10
    assert(allow(3_000_000))
    assert(!allow(0))
    now += 10
    assert(!allow(3000))
    assert(allow(2600))
  }
})

test('preloads reserve a release in both budgets and never spend a refused charge', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  for (const [routes, burst] of [[6, 1000], [512, 1536], [2000, 4096], [5000, 4096]]) {
    const allow = downloadBudget(1_000_000, routes)
    if (routes < burst) {
      assert(!allow(2_000_001, true))
      assert(allow(1_000_000, true))
      assert(allow(1_000_000, true))
      assert(!allow(1, true))
      for (let i = 2; i < burst - routes; i++) assert(allow(0, true))
    }
    assert(!allow(0, true))
    for (let i = 1; i < Math.min(routes, burst); i++) assert(allow(0))
    assert(allow(routes < burst ? 1_000_000 : 3_000_000))
    assert(!allow(0))
  }
  const mixed = downloadBudget(1_000_000, 6)
  assert(mixed(1_000_000))
  assert(mixed(1_000_000, true))
  assert(!mixed(1, true))
  now += 1000
  assert(mixed(2 ** 18, true))
  assert(!mixed(1, true))
  assert(mixed(1_000_000))
  assert(!mixed(1))
})

test('cancelled relay preloads leave one large foreground download on the same seat', async t => {
  const { publish, seat, http, origin } = await relay(t)
  const { pass } = await seat(await publish())
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const headers = { Cookie: pass.cookie, [preloadHeader]: '32' }
  for (const status of [200, 200, 429]) {
    const req = request(origin + large, { headers, ca: tls.certificate, agent: false }).end()
    const [res] = await once(req, 'response', { signal: AbortSignal.timeout(4000) })
    res.destroy()
    assert.equal(res.statusCode, status)
    assert.equal(res.headers[preloadHeader], status === 200 ? '32' : undefined)
  }
  // A range still pays the full decoded price, but needs only one byte on the wire.
  const foreground = { Cookie: pass.cookie, Range: 'bytes=0-0' }
  assert.equal((await http(large, { headers: foreground })).status, 206)
  assert.equal((await http(large, { headers: foreground })).status, 429)
})

test('a guest downloading many files leaves room for others to visit, join and recover', async t => {
  const { publish, seat, http, greet } = await relay(t)
  const host = await publish()
  const first = await seat(host)
  const headers = { Cookie: first.pass.cookie }
  // Existing limits predate the mock. Start after them and keep the final 10 ms exact.
  let now = Math.ceil(performance.now()) + 20_000
  t.mock.method(performance, 'now', () => now)
  // HEAD exercises the same request limit without needing a thousand files on disk.
  async function burst(path: string) {
    for (let i = 0; i < 125; i++) {
      const results = await Promise.all(Array.from({ length: 8 }, () => http(path, { headers, method: 'HEAD' })))
      assert(results.every(r => r.status === 200), 'Unexpected refusal at ' + path + ' after ' + (8 * i))
    }
  }
  await burst(large)
  assert.equal((await http('/catalog.json', { headers })).status, 429)
  assert.equal((await http('/?ref=friend')).status, 200)
  const second = await seat(host)
  const both = { Cookie: headers.Cookie + '; ' + second.pass.cookie }
  assert.equal((await http('/catalog.json', { headers: both })).status, 200)
  first.guest.socket.terminate()
  await first.pipe.closed()
  const resumed = await greet({ key: first.pass.key })
  const pair = await host.hear('pair')
  assert(pair.resume && pair.slot === first.slot)
  const pipe = await host.dial(pair.pair)
  assert.equal(await resumed.text(), paired)
  assert.equal((await http('/catalog.json', { headers })).status, 429, 'resuming must not reset the seat budget')
  // Refill the public budget, then spend all of it with the guest cookie attached.
  now += 20_000
  await burst('/')
  assert.equal((await http('/app.js')).status, 429)
  assert.equal((await http('/admit', { method: 'POST' })).status, 429)
  assert.equal((await http('/catalog.json?x', { headers })).status, 429)
  assert.equal((await http('/catalog.json')).status, 429)
  assert.equal((await http('/catalog.json', { headers })).status, 200)
  resumed.send('still playing')
  assert.equal(await pipe.text(), 'still playing')
  now += 10
  assert.equal((await http('/app.js')).status, 200)
})

test('twelve active reads occupy one seat until the responses close', async t => {
  const { publish, seat, http } = await relay(t)
  const host = await publish()
  const first = await seat(host)
  const second = await seat(host)
  const headers = { Cookie: first.pass.cookie }
  const both = { Cookie: first.pass.cookie + '; ' + second.pass.cookie }
  // Hold real TLS responses open without relying on OS socket buffer sizes.
  const held: (() => void)[] = []
  let full!: () => void
  const ready = new Promise<void>(resolve => { full = resolve })
  const end = ServerResponse.prototype.end
  const pause = t.mock.method(ServerResponse.prototype, 'end', function (this: ServerResponse, ...args: unknown[]) {
    const finish = () => Reflect.apply(end, this, args)
    if (this.req.method !== 'HEAD' || this.statusCode !== 200 || held.length === 12) return finish()
    held.push(finish)
    if (held.length === 12) full()
    return this
  })
  const pending = Array.from({ length: 12 }, () => http(large, { headers, method: 'HEAD' }))
  try {
    assert.equal(await Promise.race([ready, ...pending]), undefined, 'Expected twelve open responses')
    assert.equal((await http('/catalog.json', { headers })).status, 429)
    assert.equal((await http('/catalog.json', { headers: both })).status, 200)
  } finally {
    pause.mock.restore()
    for (const finish of held) finish()
    await Promise.all(pending)
  }
  assert.equal((await http('/catalog.json', { headers })).status, 200)
})

test('one IPv6 network counts as one source', () => {
  assert.equal(household('::ffff:192.0.2.7'), '192.0.2.7')
  assert.equal(household('192.0.2.7'), '192.0.2.7')
  assert.equal(household('2001:db8:1:2::9'), household('2001:db8:1:2:a:b:c:d'))
  assert.notEqual(household('2001:db8:1:2::9'), household('2001:db8:1:3::9'))
  assert.equal(household('::1'), '0:0:0:0')
  assert.equal(household('2001:db8::'), '2001:db8:0:0')
})

test('one source cannot take every connection, and a closed one makes room again', async t => {
  const sources = trackSources(1) // 40 connections for each source
  const server = createServer(sources.accept).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { sources.close(); server.close() })
  const { port } = server.address() as AddressInfo
  const open = async () => {
    const socket = connectTCP(port, '127.0.0.1').on('error', () => {})
    await once(socket, 'connect')
    return socket
  }
  const sockets = await Promise.all(Array.from({ length: 40 }, open))
  const extra = await open()
  await once(extra, 'close', { signal: AbortSignal.timeout(4000) })
  assert(sockets.every(socket => !socket.destroyed))
  sockets[0].destroy()
  while (sources.of(sockets[1])!.open === 40) await new Promise(setImmediate)
  const next = await open()
  await new Promise(done => setTimeout(done, 50))
  assert(!next.destroyed)
})

/** Stands in for a socket whose backlog a test can choose. */
function fake() {
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number, bufferedAmount: 0, sent: [] as unknown[], code: 0,
    send(data: unknown) { socket.sent.push(String(data)) },
    ping() {}, pong() {},
    close(code: number) { socket.code = code; socket.readyState = WebSocket.CLOSING },
    terminate() { socket.readyState = WebSocket.CLOSED; socket.emit('close', 1006) }
  })
  return socket
}

for (const direction of ['guest', 'desktop'] as const) {
  test(`a slow ${direction} misses old game packets, keeps control messages and cannot grow the backlog`, () => {
    const [guest, pipe] = [fake(), fake()]
    const free = { messages: () => true, bytes: () => true }
    let ended = 0
    const pair = new Pair(guest as never, free, free, () => ended++)
    pair.attach(pipe as never)
    const slow = direction === 'guest' ? guest : pipe
    const send = (text: string, binary: boolean) => direction === 'guest'
      ? pipe.emit('message', Buffer.from(text), binary) : pair.receive(Buffer.from(text), binary)
    send('1', true)
    slow.bufferedAmount = 64 * 1024
    send('2', true)
    send('control', false)
    slow.bufferedAmount = 0
    send('3', true)
    assert.deepEqual(slow.sent, [...direction === 'guest' ? [paired] : [], '1', 'control', '3'])
    slow.bufferedAmount = 600 * 1024
    send('4', false)
    assert.equal(slow.readyState, WebSocket.CLOSED)
    assert.equal((direction === 'guest' ? pipe : guest).code, 1012)
    assert.equal(ended, 1)
  })
}

test('a game over its budget loses pictures, while a guest over its budget is cut off', () => {
  const [guest, pipe] = [fake(), fake()]
  let open = true
  const limited = { messages: () => open, bytes: () => true }
  const pair = new Pair(guest as never, limited, limited, () => {})
  pair.attach(pipe as never)
  open = false
  pipe.emit('message', Buffer.from('picture'), true)
  open = true
  pipe.emit('message', Buffer.from('next'), true)
  assert.deepEqual(guest.sent, [paired, 'next'])
  open = false
  pair.receive(Buffer.from('flood'), true)
  assert.deepEqual([guest.code, pipe.code, pipe.sent], [1008, 1008, []])
})

test('a flood or an oversized packet ends that guest only', async t => {
  const { publish, seat, greet } = await relay(t)
  const host = await publish()
  const calm = await seat(host)
  for (const attack of [
    (socket: WebSocket) => { for (let i = 0; i < 2600; i++) socket.send('x') },
    (socket: WebSocket) => { for (let i = 0; i < 300; i++) socket.send(new Uint8Array(inputLimit)) },
    (socket: WebSocket) => { for (let i = 0; i < 100; i++) socket.ping() },
    (socket: WebSocket) => { socket.send(new Uint8Array(inputLimit + 17)) }
  ]) {
    const { guest, pipe, slot, pass } = await seat(host)
    attack(guest.socket)
    assert([1006, 1008, 1009].includes((await guest.closed())!))
    await pipe.closed()
    // A new connection does not refill what the seat has used.
    if (attack.toString().includes('2600')) {
      const back = await greet({ key: pass.key })
      const { pair } = await host.hear('pair')
      const again = await host.dial(pair)
      assert.equal(await back.text(), paired)
      for (let i = 0; i < 1200; i++) back.send('x')
      assert.equal(await back.closed(), 1008)
      await again.closed()
      host.tell({ type: 'release', slot, pair })
    }
    host.tell({ type: 'revoke', slot })
    await host.settled()
    calm.guest.send('calm')
    assert.equal(await calm.pipe.text(), 'calm')
  }
  assert.equal(host.code, undefined)
})

test('offers can exceed map capacity but stay within the guest pool and reuse freed slots', async t => {
  const { publish, http, admit } = await relay(t)
  const host = await publish()
  const offers = []
  for (let i = 0; i < guestLimit; i++) offers.push(await host.offer())
  host.tell({ type: 'offer', slot: random() })
  await host.hear('busy')
  const passes = await Promise.all(offers.map(({ invite }) => admit(invite)))
  assert.equal(new Set(passes.map(({ cookie }) => cookie.split('=')[0])).size, guestLimit)
  host.tell({ type: 'revoke', slot: offers[1].slot })
  const { invite } = await host.offer()
  const next = await admit(invite)
  assert.equal(next.cookie.split('=')[0], passes[1].cookie.split('=')[0])
  assert.equal((await http('/catalog.json', { headers: { Cookie: passes[1].cookie } })).status, 403)
  assert.equal((await http('/catalog.json', { headers: { Cookie: next.cookie } })).status, 200)
})

test('a guest who keeps coming back cannot flood the desktop that everyone shares', async t => {
  const { publish, seat, greet, redeem } = await relay(t)
  const host = await publish()
  const calm = await seat(host)
  const { slot, pass, guest, pipe } = await seat(host)
  const { slot: unused, invite } = await host.offer()
  let pairs = 0
  for (let i = 0; i < 20; i++) {
    const again = await greet({ key: pass.key })
    // Settles at once, as a fast desktop would, so that only the limit slows the guest down.
    if (!host.inbox.length && again.code === undefined) {
      const cancel = new AbortController()
      const options = { signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(4000)]) }
      try {
        await Promise.race([once(host.socket, 'message', options), once(again.socket, 'close', options)])
      } finally {
        cancel.abort() // Drop the losing listener before trying again.
      }
    }
    if (!host.inbox.length) continue
    host.tell({ type: 'release', slot, pair: (await host.hear('pair')).pair })
    pairs++
    await again.closed()
  }
  assert(pairs >= 5 && pairs <= 12, `${pairs} pairs`)
  pairs = 0
  for (let i = 0; i < 20; i++) {
    const { reply } = await redeem(invite)
    if (!reply.ok) {
      assert.equal(reply.reason, 'busy')
      continue
    }
    await greet(reply)
    host.tell({ type: 'release', slot: unused, pair: (await host.hear('pair')).pair })
    await host.settled()
    pairs++
  }
  assert(pairs >= 5 && pairs <= 12, `${pairs} pairs`)
  // The seat itself and the other guest never noticed.
  guest.send('still seated')
  assert.equal(await pipe.text(), 'still seated')
  calm.guest.send('calm')
  assert.equal(await calm.pipe.text(), 'calm')
})

test('tracking parameters never bypass the public landing page byte budget', async t => {
  const root = await release(t)
  // Give the page a price above the public burst without allocating a large file.
  const manifest = new URL('routes.json', root)
  const routes = JSON.parse(await readFile(manifest, 'utf8'))
  routes['/'].bytes = 2 ** 25 + 1
  await writeFile(manifest, JSON.stringify(routes))
  const { origin, close } = await listenRelay(root, { origin: 'https://127.0.0.1:0', bind: '127.0.0.1', key: random(), ...tls })
  t.after(close)
  for (const path of ['/', '/?fbclid=x']) {
    for (const method of ['GET', 'HEAD']) {
      const req = request(origin + path, { method, ca: tls.certificate, agent: false }).end()
      const [res] = await once(req, 'response', { signal: AbortSignal.timeout(4000) })
      res.resume()
      assert.equal(res.statusCode, method === 'HEAD' ? 200 : 429)
    }
  }
})

test('four guest tabs sharing cookies can each download a cold release', async t => {
  const { publish, seat, http } = await relay(t, 5)
  const host = await publish()
  const guests = []
  for (let i = 0; i < 4; i++) guests.push(await seat(host))
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const headers = { Cookie: guests.map(({ pass }) => pass.cookie).join('; ') }
  const results = await Promise.all(guests.map(async () => (await http(large, { headers })).status))
  assert.deepEqual(results, [200, 200, 200, 200])
  // Pool only the live allowances. Revoking the others cannot refill the first.
  for (const { slot } of guests.slice(1)) host.tell({ type: 'revoke', slot })
  await host.settled()
  assert.equal((await http(large, { headers })).status, 429)
  assert.equal((await http('/catalog.json', { headers })).status, 200)
})

test('guessing links and downloading without end both run into a limit', async t => {
  const { publish, seat, redeem, http } = await relay(t)
  const host = await publish()
  const { pass, guest, pipe } = await seat(host)
  const headers = { Cookie: pass.cookie }
  // About three copies of the release, plus what refills meanwhile.
  const seen: number[] = []
  while (seen.length < 5 && seen.at(-1) !== 429) seen.push((await http(large, { headers })).status)
  assert.deepEqual(seen.slice(0, 3), [200, 200, 200])
  assert.equal(seen.at(-1), 429)
  assert.equal((await http('/catalog.json', { headers })).status, 200)
  const replies = await Promise.all(Array.from({ length: 140 }, () => redeem(random())))
  assert(replies.some(({ status, reply }) => status === 429 && reason(reply) === 'busy'))
  assert(replies.some(({ status, reply }) => status === 410 && reason(reply) === 'expired'))
  guest.send('unharmed')
  assert.equal(await pipe.text(), 'unharmed')
})

test('closing ends every stream, download and half-open connection, and frees the port', async t => {
  const { publish, seat, visit, origin, close, refused } = await relay(t)
  const host = await publish()
  const { guest, pipe } = await seat(host)
  const waiting = await visit()
  const { port } = new URL(origin)
  const idle = connectTCP(Number(port), '127.0.0.1').on('error', () => {})
  const partial = connectTLS({ port: Number(port), host: '127.0.0.1', ca: tls.certificate }).on('error', () => {})
  await Promise.all([once(idle, 'connect'), once(partial, 'secureConnect')])
  partial.write('GET / HTTP/1.1\r\n')
  const gone = Promise.all([idle, partial].map(socket => once(socket.resume(), 'close', { signal: AbortSignal.timeout(4000) })))
  const start = performance.now()
  await Promise.all([close(), close()])
  assert(performance.now() - start < 2000)
  assert.deepEqual(await Promise.all([guest, pipe, waiting, host].map(stream => stream.closed())), [1012, 1012, 1012, 1012])
  await gone
  assert(Number.isNaN(await refused('/publish')))
  const again = createServer().listen(Number(port), '127.0.0.1')
  await once(again, 'listening')
  again.close()
})

test('unsafe settings are refused with a label that repeats none of them', async t => {
  const root = await release(t)
  const good = { origin: 'https://127.0.0.1:0', bind: '127.0.0.1', key: random(), ...tls }
  for (const wrong of [{ origin: 'http://127.0.0.1:0' }, { origin: 'https://127.0.0.1:0/' }, { origin: 'https://play.invalid:0' },
    { bind: '0.0.0.0' }, { bind: 'localhost' }, { bind: '' }, { key: 'short' }, { certificate: Buffer.from('none') },
    { privateKey: Buffer.from('none') }]) {
    await assert.rejects(listenRelay(root, { ...good, ...wrong }), SetupError, JSON.stringify(wrong))
  }
  await assert.rejects(listenRelay(new URL('site/', root), good), SetupError)

  const folder = await mkdtemp(resolve('.audit/network-operator/settings-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = (name: string) => join(folder, name)
  await writeFile(file('cert.txt'), tls.certificate)
  await writeFile(file('key.txt'), tls.privateKey)
  const settings = {
    origin: 'https://127.0.0.1:4443', bind: '127.0.0.1', key: good.key,
    certificateFile: file('cert.txt'), privateKeyFile: file('key.txt')
  }
  const read = async (value: unknown) => {
    await writeFile(file('settings.json'), typeof value === 'string' ? value : JSON.stringify(value))
    return readSettings(file('settings.json'))
  }
  assert.deepEqual(await read(settings), { origin: settings.origin, bind: settings.bind, key: good.key, ...tls })
  const { bind: _, ...short } = settings
  for (const wrong of [short, { ...settings, more: '' }, { ...settings, bind: 1 }, { ...settings, origin: 'https://127.0.0.1:0' },
    { ...settings, certificateFile: 'cert.txt' }, { ...settings, privateKeyFile: file('none') }, [], 'null',
    JSON.stringify(settings).slice(0, -1), ' '.repeat(70_000)]) {
    await assert.rejects(read(wrong), error => error instanceof SetupError &&
      !error.message.includes(good.key) && !error.message.includes(folder) && error.cause === undefined)
  }
  await assert.rejects(readSettings('settings.json'), SetupError)
  await assert.rejects(readSettings(folder), SetupError)
})
