// Run from the repository root with node --import tsx, --dist <release>, --exe <packaged GameLobby.exe>.
// Pass --expect-timer for a complete --with-timer package. Omit it for an ordinary or damaged copy.
// --internet also gives the test profile a local operator setting. Nothing is published.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { connectRoom } from '../../web/network.ts'
import { arena } from '../play/arena.mjs'
import { button, label } from '../play/seat.mjs'

const { values } = parseArgs({ options: {
  exe: { type: 'string' }, dist: { type: 'string', default: 'dist' },
  'expect-timer': { type: 'boolean', default: false }, internet: { type: 'boolean', default: false }
} })
assert(process.platform === 'win32' && process.arch === 'x64')
// Preserve the spelling used by shortcuts when the installation path has mixed case.
const exe = resolve(values.exe)
assert.equal(basename(await realpath(exe)).toLowerCase(), 'gamelobby.exe')
const wanted = values['expect-timer']
const { catalog, driver } = await arena(resolve(values.dist))
const audit = join(await realpath('.'), '.audit')
await mkdir(audit, { recursive: true })
assert.equal(await realpath(audit), audit)
const work = await mkdtemp(join(audit, 'network-desktop-'))
process.env.GAMELOBBY_WORK = work
process.env.GAMELOBBY_COMMAND = JSON.stringify([exe, '--remote-debugging-address=127.0.0.1', '--mute-audio'])
const { launch, lobbyProcess, children, until, alive } = await import('../../desktop/tests/app.mjs')

let app, guest, timer, room, id, client, failure
let snapshots = 0, frames = 0, inputs = 0, tick = 0, ack = 0, interrupted = false
const failed = error => { failure ??= error }
const wait = (what, ready) => until(what, () => {
  if (failure) throw failure
  return ready()
}, 45000)
async function advancing(steps = 20) {
  const prior = { snapshots, frames, inputs, tick, ack }
  await wait('guest simulation and input', () =>
    snapshots > prior.snapshots + 18 && frames > prior.frames + 12 && inputs > prior.inputs + 6 &&
    tick >= prior.tick + steps && ack > prior.ack)
}
try {
  const data = await mkdtemp(join(work, 'profile-'))
  if (values.internet) await writeFile(join(data, 'internet.json'), JSON.stringify({
    origin: 'https://127.0.0.1:4201', key: randomBytes(32).toString('base64url')
  }))
  app = await launch({ data })
  const { page } = await app.attach()
  await label(page, 'Your name').fill('Captain')
  assert.equal(await page.evaluate(() => !!window.gamelobby.internet), values.internet)
  const origin = new URL(page.url()).origin
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(await page.evaluate(() => fetch('/catalog.json').then(r => r.json()).then(c => c.revision)), catalog.revision)
  const utility = lobbyProcess(app.pid)
  assert(utility)
  const file = join(dirname(exe), 'resources', 'gamelobby-timer.exe')
  const helpers = () => {
    assert(alive(utility))
    const found = children(utility).filter(({ line }) => line.includes('gamelobby-timer.exe'))
    for (const { line } of found) assert.equal(line.replaceAll('"', '').trim().toLowerCase(), file.toLowerCase())
    return found.map(({ pid }) => pid)
  }
  assert.deepEqual(helpers(), [])
  // Keep the LAN switch off. The host already has the room code on its own socket.
  let code, desktopInputs = 0
  page.on('websocket', socket => {
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      const event = JSON.parse(payload)
      if (event.type === 'state') code = event.room.code
      if (event.type === 'error') failed(Error(event.message))
    })
    socket.on('framesent', ({ payload }) => { if (typeof payload !== 'string') desktopInputs++ })
  })
  // Close the renderer's real connection once. The normal client owns all recovery.
  await page.evaluate(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        if (new URL(this.url).pathname === '/ws') window.interruptParty = () => this.close(4000)
      }
    }
  })
  await page.locator('.game', { hasText: 'Arena' }).getByRole('button', { name: 'Create party' }).click()
  await wait('a local room', () => code)
  guest = connectRoom(catalog, {
    onOpen() { if (!id) guest.send({ type: 'join', name: 'Guest', code }) },
    onClose(reason) { failed(Error(reason)) },
    onEvent(event) {
      if (event.type === 'error') return failed(Error(event.message))
      if (event.type === 'state') {
        id ??= event.selfId
        room = event.room
        if (room.disconnected.length) interrupted = true
      } else {
        try {
          assert.equal(event.matchId, room.match.id)
          client.receive(event.payload, performance.now())
          snapshots++
        } catch (error) { failed(error) }
      }
    }
  }, origin.replace('http:', 'ws:') + '/ws')
  await wait('the guest to join', () => room?.players.length === 2)
  const captain = room.hostId
  assert.notEqual(captain, id)
  timer = setInterval(() => {
    if (room.phase !== 'playing') return
    try {
      const frame = client.frame(performance.now())
      if (!frame) return
      frames++
      assert(frame.net.serverTick >= tick)
      tick = frame.net.serverTick
      ack = frame.net.ack
    } catch (error) { failed(error) }
  }, 16)

  async function ready() {
    await wait('guest loading', () => room.phase === 'loading' && (room.hostId === id || room.ready.includes(captain)))
    assert.deepEqual(helpers(), [])
    const match = room.match
    tick = ack = 0
    client = driver.createHeadlessClient(match, id, payload => {
      inputs++
      guest.send({ type: 'data', matchId: match.id, payload })
    })
    guest.send({ type: 'ready', matchId: match.id })
    await wait('playing', () => room.phase === 'playing')
    await advancing()
    return match.id
  }

  for (const action of wanted ? ['return', 'loss', 'handoff'] : ['return', 'handoff']) {
    await button(page, 'Launch').click()
    const match = await ready()
    const active = helpers()
    assert.equal(active.length, Number(wanted), 'local 120 Hz match')
    if (action === 'loss') {
      // Only the helper just identified as the single child at this package's exact resource path.
      assert(Number.isSafeInteger(active[0]) && active[0] > 0)
      process.kill(active[0])
      await wait('timer exit', () => !alive(active[0]))
      await advancing(180)
      assert.equal(room.match.id, match)
      assert.deepEqual(helpers(), [])
    } else if (action === 'return') {
      const before = desktopInputs
      await page.evaluate(() => window.interruptParty())
      await wait('ordinary recovery', () => interrupted && !room.disconnected.length && desktopInputs > before + 5)
      await advancing()
      assert.equal(room.match.id, match)
      assert.equal(room.hostId, captain)
      assert.deepEqual(helpers(), active)
    } else {
      await page.reload()
      await wait('permanent handoff', () => room.hostId === id)
      await advancing()
      assert.equal(room.match.id, match)
      assert.deepEqual(helpers(), [])
      guest.send({ type: 'return' })
    }
    if (action !== 'handoff') {
      await button(page, 'End match').click()
      await button(page, 'End for everyone?').click()
    }
    await wait('back in party', () => room.phase === 'lobby')
    client.dispose()
    assert.deepEqual(helpers(), [])
    for (const pid of active) assert(!alive(pid))
  }
  guest.send({ type: 'launch' })
  await ready()
  assert.deepEqual(helpers(), [], 'the new captain runs an ordinary round')
  guest.send({ type: 'return' })
  await wait('final return', () => room.phase === 'lobby')
  client.dispose()
  console.log({ revision: catalog.revision, map: room.mapId, timer: wanted, internet: values.internet, snapshots, frames, inputs })
} finally {
  clearInterval(timer)
  guest?.close()
  await app?.stop()
  if (dirname(await realpath(work)) === audit) await rm(work, { recursive: true, maxRetries: 5 })
}
