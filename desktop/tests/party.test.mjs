import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttp } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { WebSocket } from 'ws'
import { launch, root, until } from './app.mjs'

let app, page, blocker
const stops = []
before(async () => {
  blocker = createServer().listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  app = await launch({ env: { GAMELOBBY_SHARE_PORT: String(blocker.address().port) } })
  page = (await app.attach()).page
})
after(async () => {
  blocker.close()
  stops.forEach(stop => stop())
  await app?.stop()
})

async function lobby(revision) {
  const server = spawn(process.execPath, [join(root, 'build/test/lobby/server.mjs')], { env: { ...process.env, PORT: '0', REVISION: revision } })
  stops.push(() => server.kill())
  const [line] = await once(server.stdout, 'data')
  return /http:\S+(?=\/)/.exec(String(line))[0]
}
async function web(handler) {
  const server = createHttp(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  stops.push(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port
}
const resolve = text => page.evaluate(invite => gamelobby.resolveInvite(invite), text)
const code = '/#join=ABCDEFGH'
/** Open a socket from a page frame and trade one message. */
const talk = (url, frame = page) => frame.evaluate(target => new Promise(done => {
  const socket = new WebSocket(target)
  socket.onopen = () => socket.send('hi')
  socket.onmessage = ({ data }) => { done(data); socket.close() }
  socket.onclose = ({ code }) => done(code)
}), url)

test('joins a friend and only that friend', async () => {
  const [friend, stranger] = await Promise.all([lobby('fixture-1'), lobby('fixture-1')])
  const socketUrl = friend.replace('http', 'ws') + '/ws'
  const elsewhere = stranger.replace('http', 'ws') + '/ws?revision=fixture-1'
  const query = '?revision=fixture-1'
  assert.equal(await talk(socketUrl + query), 1006)
  assert.deepEqual(await resolve(friend + code), { ok: true, socketUrl, code: 'ABCDEFGH' })
  assert.equal(await talk(socketUrl + query), 'fixture-1 echoes hi')
  assert.equal(await talk(socketUrl + '?revision=old'), 4001)
  assert.equal(await talk(elsewhere), 1006)
  assert.equal(await talk(socketUrl.replace('/ws', '/other') + query), 1006)
  assert.equal(await page.evaluate(url => fetch(url).then(() => 'loaded', () => 'refused'), friend + '/catalog.json'), 'refused')
  assert.equal(await talk(page.url().replace('http', 'ws') + 'ws' + query), 'fixture-1 echoes hi')

  // A sandboxed frame that inherits the page's own policy still cannot use the permission.
  await page.evaluate(() => new Promise(done => {
    const frame = document.createElement('iframe')
    frame.sandbox.add('allow-scripts')
    frame.srcdoc = 'inherits'
    frame.onload = done
    document.body.append(frame)
  }))
  assert.equal(await talk(socketUrl + query, page.frames().at(-1)), 1006)

  // A failed attempt leaves the current party alone. Leaving ends the permission, and so does a reload.
  assert.deepEqual(await resolve('nonsense'), { ok: false, reason: 'invalid' })
  assert.equal(await talk(socketUrl + query), 'fixture-1 echoes hi')
  await page.evaluate(() => { location.href = 'https://example.com/' })
  await page.waitForTimeout(200)
  assert.equal(await talk(socketUrl + query), 'fixture-1 echoes hi', 'a denied navigation keeps the party')
  await page.evaluate(() => gamelobby.leaveHost())
  assert.equal(await talk(socketUrl + query), 1006)
  assert.equal((await resolve(friend + code)).ok, true)
  await page.reload()
  assert.equal(await talk(socketUrl + query), 1006)
})

test('says why a host does not fit', async () => {
  const [old, target, closed] = await Promise.all([lobby('fixture-0'), lobby('fixture-1'), web(() => {})])
  let followed = 0
  const counter = await web((_, res) => { followed++; res.end('{"revision":"fixture-1"}') })
  const hosts = {
    version: [old],
    unreachable: await Promise.all([
      'http://127.0.0.1:1',
      web((_, res) => res.writeHead(302, { Location: counter + '/catalog.json' }).end()),
      web((_, res) => res.writeHead(404).end()),
      web((_, res) => res.end('<html>')),
      web((_, res) => res.end('null')),
      web((_, res) => { res.write('{"revision":"fixture-1","x":"'); const fill = () => { while (res.write('x'.repeat(65536)));  res.once('drain', fill) }; fill() }),
      web((_, res) => { const drip = setInterval(() => res.write(' '), 200); res.on('close', () => clearInterval(drip)) }),
      closed
    ])
  }
  // Only a lobby with another build is worth a browser. This run is hidden, so it opens nothing for real.
  const open = () => page.evaluate(() => gamelobby.openInvite('https://example.com/'))
  assert.equal(await open(), false)
  for (const host of hosts.version) assert.deepEqual(await resolve(host + code), { ok: false, reason: 'version' })
  assert.equal(await open(), true)
  // The driver's calls count as a press. A page that calls long after one gets nothing.
  assert.deepEqual(await page.evaluate(async () => {
    while (navigator.userActivation.isActive) await new Promise(done => setTimeout(done, 100))
    return [await gamelobby.openInvite(), navigator.userActivation.isActive]
  }), [false, false])
  assert.equal(await open(), true)
  // An answer that comes after a later invitation offers nothing.
  assert.equal((await page.evaluate(async invite => {
    const pending = gamelobby.resolveInvite(invite)
    await gamelobby.resolveInvite('nonsense')
    return pending
  }, old + code)).ok, false)
  assert.equal(await open(), false)
  for (const after of ['nonsense', target + code]) {
    await resolve(old + code)
    await resolve(after)
    assert.equal(await open(), false, after)
  }
  await resolve(old + code)
  await page.evaluate(() => gamelobby.leaveHost())
  assert.equal(await open(), false)
  await resolve(old + code)
  const began = Date.now()
  for (const host of hosts.unreachable) assert.deepEqual(await resolve(host + code), { ok: false, reason: 'unreachable' }, host)
  assert.equal(await open(), false)
  assert.ok(Date.now() - began < 14_000, 'two silent hosts take five seconds each')
  assert.equal(followed, 0)
  assert.equal(await talk(old.replace('http', 'ws') + '/ws?revision=fixture-0'), 1006)
  // Leaving overrules an answer that is still on its way.
  const late = await page.evaluate(async invite => {
    const pending = gamelobby.resolveInvite(invite)
    await gamelobby.leaveHost()
    return pending
  }, target + code)
  assert.equal(late.ok, false)
  assert.equal(await talk(target.replace('http', 'ws') + '/ws?revision=fixture-1'), 1006)
})

test('sharing comes and goes without dropping anyone', async () => {
  await page.evaluate(() => {
    window.heard = []
    window.unsubscribe = gamelobby.onSharing(s => heard.push(s.on))
    window.host = new WebSocket('ws://' + location.host + '/ws?revision=fixture-1')
    return new Promise(done => { host.onopen = done })
  })
  const share = on => page.evaluate(value => gamelobby.setSharing(value), on)
  const { port } = blocker.address()
  assert.deepEqual(await share(true), { on: false, addresses: [], port: null, error: `Port ${port} is already in use by another program.` })
  await new Promise(done => blocker.close(done))

  const on = await share(true)
  assert.deepEqual([on.on, on.port, on.error], [true, port, null])
  assert.deepEqual([on.addresses, on.networks], [['127.0.0.1'], undefined], 'the only address it listens on')
  assert.deepEqual(await page.evaluate(() => gamelobby.sharing()), on)
  const url = `ws://127.0.0.1:${port}/ws?revision=fixture-1`
  const guest = new WebSocket(url, { origin: `http://127.0.0.1:${port}` })
  await once(guest, 'open')
  const echo = async text => { guest.send(text); return String((await once(guest, 'message'))[0]) }
  assert.equal(await echo('one'), 'fixture-1 echoes one')
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/catalog.json`)).json()).revision, 'fixture-1')

  assert.equal((await share(false)).on, false)
  assert.equal(await echo('two'), 'fixture-1 echoes two')
  const [refusal] = await once(new WebSocket(url), 'error')
  assert.equal(refusal.code, 'ECONNREFUSED')
  // Fast toggles settle on the last choice.
  const last = await page.evaluate(async () => (await Promise.all([true, false, true].map(v => gamelobby.setSharing(v)))).at(-1))
  assert.equal(last.on, true)
  assert.equal(await echo('three'), 'fixture-1 echoes three')
  assert.equal(await page.evaluate(() => host.readyState), 1)
  assert.deepEqual(await page.evaluate(() => { unsubscribe(); return heard }), [false, true, false, true, false, true])
  await share(false)
  assert.equal((await page.evaluate(() => heard)).length, 6)
  guest.terminate()
  await until('the guest to leave', () => guest.readyState === 3)
})
