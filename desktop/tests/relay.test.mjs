import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, lobbyProcess, root, until } from './app.mjs'

const setup = { origin: 'https://relay.example', key: 'k'.repeat(43) }
const party = { code: 'ABCD2345', playerId: '0b9c1f3e-5a63-4d0e-9c0f-3d1f5c1f2a77' }
async function open(t, config) {
  const data = await mkdtemp(join(process.env.GAMELOBBY_WORK ?? join(root, 'build/test'), 'data-'))
  if (config) await writeFile(join(data, 'internet.json'), JSON.stringify(config))
  const app = await launch({ data })
  t.after(() => app.stop())
  return (await app.attach())
}
/** What a server learns about who opened this socket. */
const mark = (page, url) => page.evaluate(target => new Promise(done => {
  const socket = new WebSocket(target + '?revision=fixture-1')
  socket.onopen = () => socket.send('owner')
  socket.onmessage = ({ data }) => { done(data); socket.close() }
  socket.onclose = ({ code }) => done(code)
}), url)
const own = page => page.url().replace('http', 'ws') + 'ws'
const heard = page => page.evaluate(() => fetch('/internet').then(r => r.json()))

test('without a relay the app never mentions the internet', async t => {
  const { page } = await open(t, { ...setup, origin: 'http://relay.example' })
  assert.equal(await page.evaluate(() => gamelobby.internet()), null)
  assert.equal(await page.evaluate(party => gamelobby.setInternet(party), party), null)
  assert.equal(await page.evaluate(() => gamelobby.copyInternetLink()), 'unreachable')
  assert.deepEqual(await heard(page), [])
  assert.equal(await mark(page, own(page)), 'no mark')
})

test('marks its own connection for its own server only', async t => {
  const { page } = await open(t, setup)
  const [{ localKey }] = await heard(page)
  assert.match(localKey, /^[\w-]{43}$/)
  assert.equal(await mark(page, own(page)), localKey)
  const friend = spawn(process.execPath, [join(root, 'build/test/lobby/server.mjs')], { env: { ...process.env, PORT: '0' } })
  t.after(() => friend.kill())
  const [line] = await once(friend.stdout, 'data')
  const host = /http:\S+(?=\/)/.exec(String(line))[0]
  const { socketUrl } = await page.evaluate(link => gamelobby.resolveInvite(link), host + '/#join=ABCDEFGH')
  assert.equal(await mark(page, socketUrl), 'no mark')
  assert.equal(await mark(page, own(page)), localKey)
})

test('opens, stops and starts closed after a crash', async t => {
  const app = await open(t, setup)
  const { page } = app
  await page.evaluate(() => { window.states = []; window.quiet = gamelobby.onInternet(state => states.push(state)) })
  const state = () => page.evaluate(() => gamelobby.internet())
  assert.deepEqual(await state(), { operator: 'relay.example', state: 'off', error: null, links: [], until: null, guests: [] })
  assert.equal((await page.evaluate(party => gamelobby.setInternet(party), party)).state, 'connecting')
  await page.waitForFunction(() => states.at(-1)?.state === 'on')
  assert.equal(await page.evaluate(() => gamelobby.copyInternetLink()), 'busy')
  assert.deepEqual((await heard(page)).map(message => message.type), ['internet-setup', 'internet-open', 'internet-link'])
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(states)), /k{43}/, 'the page never sees the key')

  const denied = await page.evaluate(async party => {
    const tries = [{ ...party, code: 'x' }, { ...party, playerId: '' }, 5, undefined]
    return Promise.all(tries.map(value => gamelobby.setInternet(value).then(() => 'taken', () => 'refused')))
  }, party)
  assert.deepEqual(denied, ['refused', 'refused', 'refused', 'refused'])

  const first = lobbyProcess(app.pid)
  process.kill(first)
  await page.waitForFunction(() => states.at(-1)?.state === 'off' && states.at(-1).error === 'unreachable')
  await until('the lobby to return', () => page.evaluate(() => fetch('/catalog.json').then(r => r.ok, () => false)))
  assert.deepEqual((await heard(page)).map(message => message.type), ['internet-setup'], 'nothing opens again by itself')

  await page.evaluate(party => gamelobby.setInternet({ ...party, code: 'XBCD2345' }), party)
  await page.waitForFunction(() => states.at(-1)?.error === 'refused')
  // Loading the page again gives up its party, so the party is no longer open either.
  await page.evaluate(party => gamelobby.setInternet(party), party)
  await page.waitForFunction(() => states.at(-1)?.state === 'on')
  await page.reload()
  await until('it to stop', async () => (await state()).state === 'off')
  assert.equal((await heard(page)).at(-1).type, 'internet-close')
})
