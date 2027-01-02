import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { WebSocket, type ClientOptions } from 'ws'
import { localCommunity } from '../../scripts/community'
import { tryCommunity } from '../../scripts/community-terminal'
import { stage } from '../../scripts/stage'
import type { ServerListing } from '../../shared/directory'
import { makeFixture } from '../packages/fixture'
import { Client, play } from '../rooms/support'

async function release(t: TestContext) {
  const audit = join(import.meta.dirname, '../../.audit')
  await mkdir(audit, { recursive: true })
  const root = await mkdtemp(join(audit, 'trial-'))
  const cleanup: (() => Promise<unknown>)[] = []
  t.after(async () => {
    try { await Promise.all(cleanup.map(close => close())) }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  const dist = join(root, 'dist')
  const catalog = await stage(dist, [await makeFixture(join(root, 'game'))])
  const clean = async () => assert.deepEqual(await readdir(join(root, '.audit')), [])
  function lobby(origin: string) {
    const ws = origin.replace('http:', 'ws:') + '/ws?revision=' + catalog.revision
    async function connect(options: ClientOptions = { origin }) {
      const socket = new WebSocket(ws, options)
      const client = new Client(socket, catalog)
      await once(socket, 'open')
      return client
    }
    async function create() {
      const owner = await connect()
      owner.send({ type: 'create', gameId: 'signal', name: 'Owner' })
      const { code } = await owner.state('lobby')
      return { owner, code }
    }
    async function list(): Promise<ServerListing[]> {
      const response = await fetch(origin + '/servers?gameId=signal')
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.equal(result.revision, catalog.revision)
      return result.servers
    }
    return { connect, create, list }
  }
  async function begin() {
    const trial = await localCommunity(root)
    cleanup.push(trial.close)
    return { ...trial, ...lobby(trial.origin) }
  }
  async function terminal(open = false) {
    const input = new PassThrough()
    const quit = new AbortController()
    const output: string[] = []
    const done = tryCommunity(root, open, input, line => {
      output.push(line)
      input.emit('prompt')
    }, quit.signal)
    cleanup.push(() => { quit.abort(); return done })
    const wait = async (prefix: string) => {
      const signal = AbortSignal.timeout(6000)
      while (!output.some(line => line.startsWith(prefix))) await once(input, 'prompt', { signal })
      return output.find(line => line.startsWith(prefix))!
    }
    const origin = (await wait('Open ')).split(' ')[1]
    return { ...lobby(origin), origin, done, wait, quit, input, output }
  }
  return { dist, catalog, clean, begin, terminal }
}

test('the trial refuses damaged code before listening and clears a partial copy', async t => {
  const { dist, begin, clean } = await release(t)
  await appendFile(join(dist, 'game-0.mjs'), '\n// changed')
  await assert.rejects(begin(), /Rebuild GameLobby/)
  await clean()
})

test('only the first local creator can pair, once, with a matching origin and no desktop marker', async t => {
  const { begin, clean } = await release(t)
  const trial = await begin()
  await assert.rejects(trial.connect({}), /403|401/)
  await assert.rejects(trial.connect({ origin: 'http://127.0.0.1:1' }), /403|401/)
  await assert.rejects(trial.connect({ origin: trial.origin, headers: {
    'X-GameLobby-Owner': randomBytes(32).toString('base64url')
  } }), /403|401/)
  const first = await trial.create()
  const second = await trial.create()
  assert.notEqual(first.code, second.code)
  assert.equal(trial.prepare(second.code), undefined)
  assert.equal(trial.prepare(first.code), undefined)
  assert.deepEqual(await trial.list(), [])
  await Promise.all([trial.close(), trial.close()])
  await clean()
})

test('withdrawing during password setup leaves the party private', async t => {
  const { begin } = await release(t)
  const trial = await begin()
  const { owner, code } = await trial.create()
  const quit = new AbortController()
  const pending = trial.prepare(code)!.publish('temporary', quit.signal)
  quit.abort()
  assert.equal(await pending, undefined)
  assert.deepEqual(await trial.list(), [])
  const friend = await trial.connect()
  friend.send({ type: 'join', name: 'Friend', code })
  assert.equal((await owner.state('lobby')).players.length, 2)
})

test('approval cannot move to another owner or survive a change later in the rotation', async t => {
  const { begin } = await release(t)
  const trial = await begin()
  const { owner, code } = await trial.create()
  const prepared = trial.prepare(code)!
  owner.send({ type: 'queue-add', gameId: 'signal', mapId: 'double', position: 'end' })
  assert.equal((await owner.state('lobby')).queue.length, 2)
  assert.equal(await prepared.publish('temporary'), undefined)
  assert.equal(await prepared.publish(), undefined)
  assert.deepEqual(await trial.list(), [])
  await trial.close()

  const other = await begin()
  const solo = await other.create()
  const pending = other.prepare(solo.code)!
  const friend = await other.connect()
  friend.send({ type: 'join', name: 'Friend', code: solo.code })
  await friend.state('lobby')
  solo.owner.send({ type: 'leave' })
  assert.equal((await friend.state('lobby')).hostId, friend.id)
  assert.equal(await pending.publish(), undefined)
  assert.deepEqual(await other.list(), [])
})

test('the approved copy hosts a real round and closes only its public room when the owner leaves', async t => {
  const { begin, dist, clean, catalog } = await release(t)
  const trial = await begin()
  const response = await fetch(trial.origin + '/catalog.json')
  assert.match(response.headers.get('GameLobby-Operator')!, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.deepEqual(await response.json(), catalog)
  const { owner, code } = await trial.create()
  const friend = await trial.create()
  assert.deepEqual(await trial.list(), [])
  const rotation = trial.prepare(code)!
  const password = randomBytes(18).toString('hex')
  const pending = rotation.publish(password)
  assert.equal(await rotation.publish(), undefined)
  const ended = await pending
  assert(ended && !ended.aborted)
  const room = await owner.state('lobby')
  const rows = await trial.list()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, room.publicServer!.id)
  assert(rows[0].password && !rows[0].accountsOnly)
  for (const secret of [password, code, owner.token, friend.code]) assert(!JSON.stringify(rows).includes(secret))
  // Simulate replacing the source after startup. Neither change may reach the match.
  for (const name of ['worker.mjs', 'game-0.mjs']) await writeFile(join(dist, name), 'throw Error()')
  const match = await play([owner])
  for (let i = 1; i <= 3; i++) {
    owner.data(match, 1)
    const message = await owner.next()
    assert(message instanceof Uint8Array)
    assert.equal(message.at(-1), i)
    if (i < 3) await owner.state('playing')
  }
  const result = await owner.state('lobby')
  assert(result.result)
  const stopped = once(ended, 'abort', { signal: AbortSignal.timeout(3000) })
  owner.send({ type: 'leave' })
  await stopped
  assert.deepEqual(await trial.list(), [])
  friend.owner.send({ type: 'rename', name: 'Still here' })
  assert.equal((await friend.owner.state('lobby')).code, friend.code)
  await trial.close()
  await clean()
})

test('hidden terminal approval keeps private parties connected when the rotation ends', async t => {
  const { terminal, clean } = await release(t)
  const { create, list, wait, done, input, output } = await terminal()
  const { owner, code } = await create()
  input.write(code.toLowerCase() + '\r')
  await wait('Enter a temporary')
  const password = randomBytes(18).toString('hex')
  input.write(password + '\r')
  await wait('Listed locally.')
  assert((await list())[0].password)
  const friend = await create()
  owner.send({ type: 'leave' })
  await wait('The rotation ended.')
  assert.deepEqual(await list(), [])
  friend.owner.send({ type: 'rename', name: 'Playing' })
  assert.equal((await friend.owner.state('lobby')).code, friend.code)
  input.write('\x03')
  assert(await done)
  for (const secret of [code, code.toLowerCase(), password, friend.code]) {
    assert(!output.join('\n').includes(secret))
  }
  await clean()
})

test('an empty password cannot open a server, and an open trial needs explicit confirmation', async t => {
  const { terminal, clean } = await release(t)
  for (const open of [false, true]) {
    const prompt = await terminal(open)
    prompt.input.write((await prompt.create()).code + '\r')
    await prompt.wait(open ? 'Type OPEN' : 'Enter a temporary')
    prompt.input.write('\r')
    assert.equal(await prompt.done, false)
    await clean()
  }
  const guest = await terminal(true)
  guest.input.write((await guest.create()).code + '\r')
  await guest.wait('Type OPEN')
  guest.input.write('OPEN\r')
  await guest.wait('Listed locally.')
  assert.equal((await guest.list())[0].password, false)
  guest.input.end()
  assert(await guest.done)
  await clean()
})

test('interrupting a terminal prompt stops both listeners and discards the checked copy', async t => {
  const { terminal, clean } = await release(t)
  const trial = await terminal()
  const response = await fetch(trial.origin + '/catalog.json')
  const operator = response.headers.get('GameLobby-Operator')
  assert(operator && operator !== trial.origin)
  assert.match(operator, /^http:\/\/127\.0\.0\.1:\d+$/)
  await response.arrayBuffer()
  const { owner, code } = await trial.create()
  trial.input.write(code + '\r')
  await trial.wait('Enter a temporary')
  const closed = once(owner.socket, 'close', { signal: AbortSignal.timeout(3000) })
  trial.quit.abort()
  assert(await trial.done)
  await closed
  for (const origin of [trial.origin, operator]) {
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(3000) }), { name: 'TypeError' })
  }
  assert(!trial.output.some(line => line.startsWith('Listed locally.')))
  await clean()
})
