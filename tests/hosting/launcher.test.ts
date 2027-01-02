import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { on, once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { WebSocket, type ClientOptions } from 'ws'
import { localCommunity } from '../../scripts/community'
import { tryCommunity } from '../../scripts/community-terminal'
import { digest } from '../../scripts/site'
import { releaseId, stage } from '../../scripts/stage'
import { claimBuild } from '../../shared/build'
import { accountsHeader } from '../../shared/accounts'
import type { ServerListing } from '../../shared/directory'
import { portable } from '../../shared/sync'
import { validVisitRoute } from '../../shared/visit'
import { accountClient } from '../../web/network/accounts'
import { makeFixture } from '../packages/fixture'
import { Client, play, state } from '../rooms/support'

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
    async function create(name = 'Owner') {
      const owner = await connect()
      owner.send({ type: 'create', gameId: 'signal', name })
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
  async function terminal(mode?: '--open' | '--accounts') {
    const input = new PassThrough()
    const quit = new AbortController()
    const output: string[] = []
    const done = tryCommunity(root, mode, input, line => {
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
  return { root, dist, catalog, clean, begin, terminal }
}

test('a concurrent build asks the host to wait and leaves its release alone', async t => {
  const { root, dist, clean } = await release(t)
  await mkdir(join(root, '.audit'))
  const unlock = claimBuild(dist, 'build')
  assert(unlock)
  const output: string[] = []
  try {
    const success = await tryCommunity(root, undefined, new PassThrough(), line => output.push(line), AbortSignal.timeout(6000))
    assert(!success)
    assert(output.some(line => line.includes('build is in progress')))
    assert.equal((await readdir(join(root, '.audit'))).length, 1)
  } finally { unlock() }
  await clean()
})

test('the trial refuses damaged code before listening and clears a partial copy', async t => {
  const { root, dist, begin, clean } = await release(t)
  await appendFile(join(dist, 'game-0.mjs'), '\n// changed')
  await assert.rejects(begin(), /Rebuild GameLobby/)
  const output: string[] = []
  assert(!await tryCommunity(root, undefined, new PassThrough(), line => output.push(line), AbortSignal.timeout(6000)))
  assert(output.some(line => line.includes('npm run build')))
  assert(!output.join('\n').includes(root))
  await clean()
})

test('a different SDK asks the host to rebuild the games too', async t => {
  const { root, dist, catalog, clean } = await release(t)
  const path = join(dist, 'release.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  manifest.packaging = digest('older packaging inputs')
  const revision = releaseId(JSON.stringify(manifest))
  await writeFile(path, JSON.stringify(manifest))
  await writeFile(join(dist, 'catalog.json'), JSON.stringify({ ...catalog, revision }))
  const output: string[] = []
  assert(!await tryCommunity(root, undefined, new PassThrough(), line => output.push(line), AbortSignal.timeout(6000)))
  assert(output.some(line => line.includes('npm run setup')))
  assert(!output.join('\n').includes(root))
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

test('pasting the first party link works without printing it or spending approval on a malformed entry', async t => {
  const { terminal, clean } = await release(t)
  const trial = await terminal()
  const { code } = await trial.create()
  trial.input.write('abc\r')
  await trial.wait('Use the eight')
  const another = 'http://localhost:1/#join=' + code
  const prompted = once(trial.input, 'prompt', { signal: AbortSignal.timeout(3000) })
  trial.input.write(another + '\r')
  await prompted
  assert(trial.output.at(-1)?.startsWith('Use the eight'))
  assert.deepEqual(await trial.list(), [])
  trial.input.write(trial.origin + '/#join=' + code + '\r')
  await trial.wait('Enter a temporary')
  trial.input.write('test-only\r')
  await trial.wait('Listed locally.')
  assert.equal((await trial.list()).length, 1)
  assert(!trial.output.join('\n').includes(code))
  trial.quit.abort()
  assert(await trial.done)
  await clean()
})

test('a link to a different party spends the single attempt even after a format correction', async t => {
  const { terminal, clean } = await release(t)
  const trial = await terminal()
  await trial.create()
  const second = await trial.create()
  trial.input.write('not a code\r')
  await trial.wait('Use the eight')
  trial.input.write(trial.origin + '/#join=' + second.code + '\r')
  assert.equal(await trial.done, false)
  assert(!trial.output.join('\n').includes(second.code))
  assert(!trial.output.some(line => line.startsWith('Enter a temporary')))
  await clean()
})

test('an empty password cannot open a server, and an open trial needs explicit confirmation', async t => {
  const { terminal, clean } = await release(t)
  for (const open of [false, true]) {
    const prompt = await terminal(open ? '--open' : undefined)
    prompt.input.write((await prompt.create()).code + '\r')
    await prompt.wait(open ? 'Type OPEN' : 'Enter a temporary')
    prompt.input.write('\r')
    assert.equal(await prompt.done, false)
    await clean()
  }
  const guest = await terminal('--open')
  guest.input.write((await guest.create()).code + '\r')
  await guest.wait('Type OPEN')
  guest.input.write('OPEN\r')
  await guest.wait('Listed locally.')
  assert.equal((await guest.list())[0].password, false)
  guest.input.end()
  assert(await guest.done)
  await clean()
})

test('ordinary password and open trials have neither the account hint nor the account routes', async t => {
  const { terminal, clean } = await release(t)
  for (const mode of [undefined, '--open'] as const) {
    const trial = await terminal(mode)
    const response = await fetch(trial.origin + '/catalog.json')
    assert(!response.headers.has(accountsHeader))
    await response.arrayBuffer()
    for (const path of ['/accounts', '/accounts/settings']) {
      const attempt = await fetch(trial.origin + path, { method: 'POST' })
      assert.equal(attempt.status, 404)
      await attempt.arrayBuffer()
    }
    trial.quit.abort()
    assert(await trial.done)
    await clean()
  }
})

test('the account trial only announces on a local catalog read, signs in and syncs inside the checked copy', async t => {
  const { terminal, catalog, clean } = await release(t)
  const trial = await terminal('--accounts')
  const { origin, output } = trial
  const response = await fetch(origin + '/catalog.json')
  assert.equal(response.headers.get(accountsHeader), 'terminal')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const operator = response.headers.get('GameLobby-Operator')!
  assert(operator && operator !== origin)
  assert.deepEqual(await response.json(), catalog)
  for (const [path, options] of [
    ['/catalog.json', { method: 'HEAD' }], ['/catalog.json', { headers: { Origin: operator } }],
    ['/catalog.json?x', {}], ['/app.js', {}], ['/servers?gameId=signal', {}]
  ] as const) {
    const other = await fetch(origin + path, options)
    assert(!other.headers.has(accountsHeader))
    await other.arrayBuffer()
  }
  const email = 'reader@example.test'
  const client = accountClient(origin, portable(catalog.games))
  const printed = () => output.filter(line => line.startsWith('Trial sign-in code '))
  const denied = await fetch(origin + '/accounts', {
    method: 'POST', headers: { Origin: operator, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'request', email })
  })
  assert.equal(denied.status, 400)
  assert.deepEqual(await denied.json(), { type: 'invalid' })
  assert.equal((await client.request('reader@other.test')).type, 'invalid')
  assert.equal(printed().length, 0)
  const pending = await client.request('reader@EXAMPLE.TEST')
  assert(pending.type === 'pending')
  const digits = /^Trial sign-in code (\d{8})$/.exec(await trial.wait('Trial sign-in code '))?.[1]
  assert(digits)
  const session = await pending.verify(digits)
  assert(session.type === 'session')
  assert.equal((await session.status()).type, 'active')
  const initial = await session.readSettings()
  assert(initial.type === 'settings' && initial.version === 0)
  assert.deepEqual(initial.preferences, {})
  const saved = await session.updateSettings(0, { theme: 'dark', favorites: { add: ['signal'] } })
  assert(saved.type === 'settings' && saved.version === 1)
  assert.deepEqual(saved.preferences, { theme: 'dark', favorites: ['signal'] })
  assert.equal((await session.eraseSettings(0)).type, 'conflict')
  const erased = await session.eraseSettings(1)
  assert(erased.type === 'settings' && erased.version === 2)
  assert.deepEqual(erased.preferences, {})
  assert.equal((await session.revoke()).type, 'revoked')
  assert.equal((await client.request(email)).type, 'pending')
  assert.equal(printed().length, 1)
  assert(!output.some(line => line.toLowerCase().includes(email) || /[a-f0-9]{64}/.test(line)))
  assert.deepEqual(await trial.list(), [])
  const { code, owner } = await trial.create()
  trial.input.write(code + '\r')
  await trial.wait('Type LIST')
  assert.deepEqual(await trial.list(), [])
  trial.input.write('LIST\r')
  await trial.wait('Listed locally.')
  const [server] = await trial.list()
  assert(server.accountsOnly && !server.password)
  const visible = JSON.stringify([server, await owner.state('lobby')])
  assert(!visible.includes(email) && !visible.includes(digits))
  trial.quit.abort()
  assert(await trial.done)
  await clean()
  const next = await terminal('--accounts')
  const again = await accountClient(next.origin, portable(catalog.games)).request(email)
  assert(again.type === 'pending')
  const login = await again.verify((await next.wait('Trial sign-in code ')).slice(-8))
  assert(login.type === 'session')
  const reset = await login.readSettings()
  assert(reset.type === 'settings' && reset.version === 0)
  next.input.write((await next.create()).code + '\r')
  await next.wait('Type LIST')
  next.input.write('OPEN\r')
  assert(!await next.done)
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

test('a terminal read error while waiting for the code stops the trial', async t => {
  const { terminal, clean } = await release(t)
  const trial = await terminal()
  await trial.wait('Enter your private party code')
  trial.input.emit('error', new Error('test terminal disconnected'))
  assert(await trial.done)
  await clean()
})

test('stopping the terminal releases a visiting group and its private connections', async t => {
  const { terminal, clean, catalog } = await release(t)
  const trial = await terminal('--open')
  const { owner, code } = await trial.create()
  trial.input.write(code + '\r')
  await trial.wait('Type OPEN')
  trial.input.write('OPEN\r')
  await trial.wait('Listed locally.')
  await owner.state('lobby')
  const [server] = await trial.list()
  const response = await fetch(trial.origin + '/catalog.json')
  const operator = response.headers.get('GameLobby-Operator')
  await response.arrayBuffer()
  const { owner: leader, code: party } = await trial.create('Leader')
  const member = await trial.connect()
  member.send({ type: 'join', name: 'Friend', code: party })
  const players = [leader, member]
  const home = () => state(players, 'lobby')
  await home()
  leader.send({ type: 'propose', server })
  const { id } = (await home()).proposal!
  const visits: Client[] = []
  for (const player of players) {
    player.send({ type: 'answer', id, choice: 'play', request: 1 })
    const answer = await player.next()
    assert(!(answer instanceof Uint8Array) && answer.type === 'visit')
    const name = (await home()).players.find(item => item.id === player.id)!.name
    const socket = new WebSocket(trial.origin.replace('http:', 'ws:') + '/visit?revision=' + catalog.revision, { origin: trial.origin })
    await once(socket, 'open')
    const stream = on(socket, 'message', { signal: AbortSignal.timeout(4000) })
    socket.send(JSON.stringify({ type: 'visit', server, name, operator, choice: 'play', party: { id, ticket: answer.ticket } }))
    assert(validVisitRoute(JSON.parse((await stream.next()).value[0].toString()), false))
    assert.equal((await stream.next()).value[0].toString(), '{"type":"waiting"}')
    await stream.return!()
    visits.push(new Client(socket, catalog))
    await home()
  }
  leader.send({ type: 'confirm', id })
  assert.deepEqual((await home()).visiting?.members, players.map(player => player.id))
  const publicRoom = await state([owner, ...visits], 'lobby')
  assert.equal(publicRoom.players.length, 3)
  assert(visits.every(guest => !players.some(player => player.id === guest.id)))
  const signal = AbortSignal.timeout(3000)
  const closed = [owner, ...players, ...visits].map(client => once(client.socket, 'close', { signal }))
  trial.quit.abort()
  assert(await trial.done)
  await Promise.all(closed)
  await clean()
})
