import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { listenAccounts } from '../../relay/accounts/http'
import type { Access } from '../../relay/admission/service'
import { listenDirectory } from '../../relay/directory/service'
import { createHosting, type Permit } from '../../relay/hosting/service'
import { accountPath } from '../../shared/accounts'
import { listServers } from '../../web/network/directory'
import { catalog, lobby, play, state } from '../rooms/support.ts'
import { dedicated } from '../rooms/visitors.ts'

async function local(t: TestContext) {
  let now = 0
  const mail = new Map<string, string>()
  const accounts = await listenAccounts({
    clock: () => now,
    deliver: async message => { mail.set(message.email, message.code) }
  })
  t.after(accounts.close)
  async function post(input: unknown, token?: string) {
    const headers = new Headers({ Origin: accounts.origin, 'Content-Type': 'application/json' })
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const response = await fetch(accounts.origin + accountPath, {
      method: 'POST', headers, body: JSON.stringify(input)
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  async function signIn(email: string): Promise<string> {
    mail.delete(email)
    const { challenge } = await post({ type: 'request', email })
    const { token } = await post({ type: 'verify', challenge, code: mail.get(email) })
    assert(accounts.resolve(token))
    return token
  }

  let elapsed = 0
  const directory = await listenDirectory({ catalog, approve: () => undefined, now: () => elapsed })
  t.after(directory.close)
  const hosting = createHosting({ catalog, directory, resolve: accounts.resolve })
  t.after(hosting.close)
  const publisher = new AbortController()

  async function lists() {
    const answer = await listServers(directory.origin, catalog, { gameId: 'example' })
    assert(answer.ok)
    return answer.servers
  }
  function visitor(token?: string) {
    const channel = new AbortController()
    const user = hosting.visitor('local', channel.signal, token)
    assert(user)
    return { ...user, disconnect: () => channel.abort() }
  }
  return {
    accounts, directory, hosting, publisher, signIn, lists, visitor,
    logout: (token: string) => post({ type: 'revoke' }, token),
    advanceAccounts: () => { now += 60_001 },
    expireHost: () => { elapsed += 30_001 }
  }
}

async function setup(t: TestContext, access: Access = { accountsOnly: false }) {
  const localInfo = await local(t)
  const { hosting, publisher, lists } = localInfo
  const room = await dedicated(t)
  const host = await hosting.publish(publisher.signal, room.offer()!, access)
  assert(host)
  await room.owner.state('lobby')
  const [server] = await lists()
  assert.equal(server.id, host.id)
  return { ...localInfo, ...room, host, server }
}

const refused = { ok: false, reason: 'refused' }
const gone = { ok: false, reason: 'gone' }

test('a guest group and a watcher visit together without revealing their separate friends party', async t => {
  const friends = await lobby(t, 3)
  const { server, hosting, pipe, owner, visitor, host, lists } = await setup(t)
  const a = await pipe('One'), b = await pipe('Two'), c = await pipe('Three')
  const guests = [a.client, b.client, c.client]
  const watcher = { ...c.arrival, spectator: true as const }
  const permits = await Promise.all([a.arrival, b.arrival, watcher].map(arrival => visitor().approve(server, arrival)))
  assert(permits.every(item => item !== undefined))
  assert.equal(JSON.stringify(permits), '[{},{},{}]')
  a.arrival.name = 'Replacement'
  Reflect.deleteProperty(watcher, 'spectator')
  assert.deepEqual(hosting.join(server, [permits[0], {} as Permit]), refused)
  assert.deepEqual(hosting.join(server, [permits[0], permits[0]]), refused)
  assert.equal(a.client.token, '')
  assert.deepEqual(await owner.drain(), [])

  const result = hosting.join(server, permits)
  assert(result.ok)
  const room = await state([owner, ...guests], 'lobby')
  assert.deepEqual(room.players.map(p => p.name), ['Owner', 'One', 'Two', 'Three'])
  assert.deepEqual(room.publicServer?.watchOnly, [c.client.id])
  assert.deepEqual(room.seats, [owner.id, a.client.id, b.client.id])
  assert(!JSON.stringify(room).includes(friends.code))
  for (const client of friends.clients) assert(!JSON.stringify(room).includes(client.id))
  assert.deepEqual(hosting.join(server, permits), refused)
  const occupied = { ...server, players: 3, spectators: 1, space: server.space - 3 }
  assert.deepEqual(host.refresh(), occupied)
  assert.deepEqual(await lists(), [occupied])

  for (const visit of result.visits) {
    visit.leave()
    assert(visit.signal.aborted)
    await owner.state('lobby')
  }
  friends.leader.send({ type: 'ready-up', ready: true })
  const original = await state(friends.clients, 'lobby')
  assert.equal(original.code, friends.code)
  assert.deepEqual(original.seats, friends.clients.map(c => c.id))
  assert.equal(original.publicServer, undefined)
  assert.deepEqual(host.refresh(), server)
})

test('a public watcher cannot send game input even on a raw visitor pipe', async t => {
  const { owner, games, hosting, server, visitor, pipe } = await setup(t)
  const { arrival, client } = await pipe('Watcher')
  const approval = await visitor().approve(server, { ...arrival, spectator: true })
  assert(approval && hosting.join(server, [approval]).ok)
  const viewers = [owner, client]
  await state(viewers, 'lobby')
  owner.send({ type: 'launch' })
  const matchId = (await state(viewers, 'loading')).match!.id
  owner.send({ type: 'ready', matchId })
  await state(viewers, 'loading')
  await state(viewers, 'playing')
  client.send({ type: 'watching', matchId, active: true })
  client.data(matchId, 9)
  await client.drain()
  assert(games[0].output.spectators)
  owner.data(matchId, 7)
  await owner.drain()
  assert.deepEqual(games[0].inputs.map(i => [i.id, ...i.payload]), [[owner.id, 7]])
})

test('verified access uses a private login, never a room credential, and one account gets one place', async t => {
  const { signIn, visitor, hosting, owner, server, pipe, logout, accounts, advanceAccounts } =
    await setup(t, { accountsOnly: true, password: 'violet drift' })
  const email = 'player@example.invalid'
  const token = await signIn(email)
  const accountId = accounts.resolve(token)!.accountId
  assert(!hosting.visitor('local', new AbortController().signal, owner.token))
  const a = await pipe('One'), b = await pipe('Other'), c = await pipe('Third')
  assert(!await visitor().approve(server, a.arrival, 'violet drift'))
  const first = visitor(token)
  assert(!await first.approve(server, a.arrival, 'wrong'))
  const permit = await first.approve(server, a.arrival, 'violet drift')
  assert(permit)
  const visit = hosting.join(server, [permit])
  assert(visit.ok)
  const room = await state([owner, a.client], 'lobby')
  for (const secret of [email, token, accountId, 'violet drift']) {
    assert(!JSON.stringify([room, server, permit]).includes(secret))
  }

  advanceAccounts()
  const second = visitor(await signIn(email))
  const duplicate = await second.approve(server, b.arrival, 'violet drift')
  const other = await visitor(await signIn('other@example.invalid')).approve(server, c.arrival, 'violet drift')
  assert(duplicate && other)
  assert.deepEqual(hosting.join(server, [duplicate, other]), refused)
  assert.equal(c.client.token, '')
  await logout(token)
  hosting.check()
  assert(visit.visits[0].signal.aborted)
  await owner.state('lobby')
  const joined = hosting.join(server, [duplicate, other])
  assert(joined.ok, 'rejecting duplicate attendance did not spend either approval')
  await state([owner, b.client, c.client], 'lobby')
  owner.send({ type: 'remove', playerId: b.client.id })
  await state([owner, c.client], 'lobby')
  assert(joined.visits[0].signal.aborted)
  advanceAccounts()
  const later = visitor(await signIn(email))
  assert(!await later.approve(server, (await pipe('Another')).arrival, 'violet drift'))
})

test('logout before a group arrives rejects the whole batch and leaves the other permit valid', async t => {
  const { server, hosting, visitor, signIn, logout, pipe, owner } = await setup(t, { accountsOnly: true })
  const token = await signIn('first@example.invalid')
  const a = await pipe('First'), b = await pipe('Second')
  const first = await visitor(token).approve(server, a.arrival)
  const second = await visitor(await signIn('second@example.invalid')).approve(server, b.arrival)
  assert(first && second)
  await logout(token)
  assert.deepEqual(hosting.join(server, [first, second]), refused)
  assert.deepEqual(await owner.drain(), [])
  assert(hosting.join(server, [second]).ok)
  await state([owner, b.client], 'lobby')
})

test('a full room spends no grants, and one dead pipe cannot admit a partial group', async t => {
  const { hosting, visitor, publisher, lists } = await local(t)
  const { owner, offer, pipe } = await dedicated(t, 'duel')
  const host = await hosting.publish(publisher.signal, offer()!, { accountsOnly: false })
  assert(host)
  await owner.state('lobby')
  const [server] = await lists()
  const a = await pipe('First'), b = await pipe('Second')
  const one = await visitor().approve(server, a.arrival), two = await visitor().approve(server, b.arrival)
  assert(one && two)
  assert.deepEqual(hosting.join(server, [one, two]), { ok: false, reason: 'full' })
  const result = hosting.join(server, [one])
  assert(result.ok)
  await state([owner, a.client], 'lobby')
  assert.deepEqual(hosting.join(server, [two]), { ok: false, reason: 'full' })
  result.visits[0].leave()
  await owner.state('lobby')
  const bad = await pipe('Dead')
  const stale = await visitor().approve(server, { ...bad.arrival, spectator: true })
  assert(stale)
  bad.arrival.socket.terminate()
  assert.deepEqual(hosting.join(server, [two, stale]), refused)
  assert(hosting.join(server, [two]).ok)
  await state([owner, b.client], 'lobby')
})

test('only a live visit and the rotating room token can recover the same seat', async t => {
  const { hosting, visitor, server, owner, pipe } = await setup(t)
  const session = visitor(), a = await pipe('First')
  const permit = await session.approve(server, a.arrival)
  assert(permit)
  const result = hosting.join(server, [permit])
  assert(result.ok)
  const [visit] = result.visits
  await state([owner, a.client], 'lobby')
  a.client.socket.terminate()
  await owner.state('lobby')
  const back = await pipe('Back')
  assert(visit.resume(back.arrival.socket))
  back.client.send({ type: 'resume', token: a.client.token })
  await state([owner, back.client], 'lobby')
  assert.equal(back.client.id, a.client.id)
  assert.notEqual(back.client.token, a.client.token)
  session.disconnect()
  assert(visit.signal.aborted)
  assert.equal((await owner.state('lobby')).players.length, 1)
  assert(!visit.resume((await pipe('Later')).arrival.socket))
})

test('a stale listing is refused on rotation even if an old permit was approved', async t => {
  const { hosting, visitor, publisher, lists } = await local(t)
  const { owner, offer, pipe, games } = await dedicated(t)
  owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await owner.state('lobby')
  const host = await hosting.publish(publisher.signal, offer()!, { accountsOnly: false })
  assert(host)
  await owner.state('lobby')
  const [server] = await lists()
  const a = await pipe('First')
  const permit = await visitor().approve(server, a.arrival)
  assert(permit)
  await play([owner])
  games[0].output.finish({})
  await owner.state('lobby')
  const [update] = await lists()
  assert.equal(update.id, server.id)
  assert.equal(update.mapId, 'coop')
  assert(!update.modeId)
  const changed = { ok: false, reason: 'changed' }
  assert.deepEqual(hosting.inspect(server), changed)
  assert.deepEqual(hosting.join(server, [permit]), changed)
  assert.deepEqual(await lists(), [update])
  assert.deepEqual(hosting.join(update, [permit]), refused)
  assert.deepEqual(hosting.inspect({ ...update, password: true }), changed)
  assert.deepEqual(hosting.inspect({ ...update, players: 2, space: update.space - 1 }), { ok: true, server: update })
})

function busyDirectory(t: TestContext, directory: Awaited<ReturnType<typeof listenDirectory>>) {
  let attempts = 0
  const hosting = createHosting({ catalog, directory: {
    reserve(...args) {
      const lease = directory.reserve(...args)
      if (lease) return { ...lease, renew: value => ++attempts !== 2 && lease.renew(value) }
    }
  } })
  t.after(hosting.close)
  return { hosting, attempts: () => attempts }
}

test('a busy directory delays rotation without letting old selections force more writes', async t => {
  const { directory, publisher, lists } = await local(t)
  const { owner, offer, games } = await dedicated(t)
  owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await owner.state('lobby')
  const { hosting, attempts } = busyDirectory(t, directory)
  const host = await hosting.publish(publisher.signal, offer()!, { accountsOnly: false })
  assert(host)
  await owner.state('lobby')
  const [first] = await lists()
  await play([owner])
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  games[0].output.finish({})
  await owner.state('lobby')
  assert.equal(attempts(), 2)
  assert.deepEqual(await lists(), [first])
  now += 999
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(hosting.inspect(first), { ok: false, reason: 'changed' })
    assert.deepEqual(host.refresh(), first)
    hosting.check()
  }
  assert.equal(attempts(), 2)
  now++
  hosting.check()
  assert.equal(attempts(), 3)
  const [updated] = await lists()
  assert.equal(updated.id, first.id)
  assert.equal(updated.mapId, 'coop')
  assert.deepEqual(hosting.inspect(updated), { ok: true, server: updated })
  t.mock.restoreAll()
})

test('abort, expiry, explicit close and shutdown all end visits and directory visibility', async t => {
  for (const cause of ['abort', 'expiry', 'close', 'shutdown', 'owner']) {
    const { host, server, pipe, hosting, visitor, lists, publisher, expireHost, owner } = await setup(t)
    const a = await pipe('First')
    const permit = await visitor().approve(server, a.arrival)
    assert(permit)
    const result = hosting.join(server, [permit])
    assert(result.ok)
    await state([owner, a.client], 'lobby')
    const closed = once(owner.socket, 'close', { signal: AbortSignal.timeout(3000) })
    if (cause === 'abort') publisher.abort()
    if (cause === 'expiry') expireHost()
    if (cause === 'close') host.close()
    if (cause === 'shutdown') hosting.close()
    if (cause === 'owner') owner.send({ type: 'leave' })
    if (cause === 'expiry') hosting.check()
    await closed
    assert.deepEqual(hosting.inspect(server), gone)
    assert(host.signal.aborted && result.visits[0].signal.aborted)
    assert.deepEqual(await lists(), [])
    host.close()
  }
})

test('invalid access, a mismatched release and interrupted setup cannot expose the room', async t => {
  const { directory, hosting, publisher, lists } = await local(t)
  const { offer, owner } = await dedicated(t)
  const saved = offer()!
  const open = { accountsOnly: false }
  const guests = createHosting({ catalog, directory })
  t.after(guests.close)
  assert(!await guests.publish(publisher.signal, saved, { accountsOnly: true }))
  assert(!await hosting.publish(publisher.signal, { ...saved, revision: 'v'.repeat(64) }, open))
  assert(!await hosting.publish(publisher.signal, saved, { ...open, password: '' }))
  const attempt = hosting.publish(publisher.signal, saved, { ...open, password: 'checking' })
  assert(!await hosting.publish(publisher.signal, saved, open))
  hosting.close()
  assert(!await attempt)
  assert.deepEqual(await lists(), [])
  assert(saved.current())
  assert.deepEqual(await owner.drain(), [])
})

test('a late host change cannot substitute another destination during publication', async t => {
  const { hosting, publisher, lists } = await local(t)
  const { offer, owner } = await dedicated(t)
  const saved = offer()!
  const details = saved.current()!
  let changed = false
  const attempt = hosting.publish(publisher.signal, {
    ...saved, current: () => changed ? { ...details, mapId: 'coop' } : details
  }, { accountsOnly: false })
  changed = true
  assert(!await attempt)
  assert.deepEqual(await lists(), [])
  assert.deepEqual(await owner.drain(), [])
  assert(await hosting.publish(publisher.signal, saved, { accountsOnly: false }))
})

test('an approval cannot be transferred between hosts or operators even for identical rotations', async t => {
  const { hosting, directory, visitor, server, pipe, owner } = await setup(t)
  const other = await dedicated(t)
  const host = await hosting.publish(new AbortController().signal, other.offer()!, { accountsOnly: false })
  assert(host)
  await other.owner.state('lobby')
  const remote = host.refresh()!
  const session = visitor()
  const a = await pipe('Friend')
  const grant = await session.approve(server, a.arrival)
  assert(grant)
  const another = createHosting({ catalog, directory })
  t.after(another.close)
  assert.deepEqual(another.join(server, [grant]), gone)
  assert.deepEqual(hosting.join(remote, [grant]), refused)
  assert.deepEqual(await other.owner.drain(), [])
  assert(hosting.join(server, [grant]).ok)
  await state([owner, a.client], 'lobby')
  session.disconnect()
  assert(!session.current())
})

test('a busy renewal retries on the next sweep, then returns to ten-second renewals', async t => {
  const { directory, publisher, lists } = await local(t)
  const { owner, offer, games } = await dedicated(t)
  const { hosting, attempts } = busyDirectory(t, directory)
  const host = await hosting.publish(publisher.signal, offer()!, { accountsOnly: false })
  assert(host)
  await owner.state('lobby')
  // A one-map rotation has no new destination to publish.
  await play([owner])
  games[0].output.finish({})
  await owner.state('lobby')
  assert.equal(attempts(), 1)
  let now = performance.now() + 10_000
  t.mock.method(performance, 'now', () => now)
  hosting.check()
  assert.equal(attempts(), 2)
  now += 999
  hosting.check()
  assert.equal(attempts(), 2)
  now++
  hosting.check()
  assert.equal(attempts(), 3)
  now += 9999
  hosting.check()
  assert.equal(attempts(), 3)
  now++
  hosting.check()
  assert.equal(attempts(), 4)
  assert.equal((await lists())[0].id, host.id)
  t.mock.restoreAll()
})
