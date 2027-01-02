import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocket, type ClientOptions } from 'ws'
import { createAccounts } from '../../relay/accounts/service'
import type { Access } from '../../relay/admission/service'
import { listenCommunity } from '../../relay/hosting/operator'
import { attachRooms } from '../../server/rooms'
import { validVisitRoute, visitFailure } from '../../shared/visit'
import { noticeReader } from '../../web/network/validate'
import { catalog, lobby, play, state, type Client } from '../rooms/support.ts'
import { dedicated } from '../rooms/visitors.ts'

const password = 'mint fixture'
const address = 'player@example.invalid'

function inbox(socket: WebSocket) {
  const messages: string[] = []
  const read = noticeReader(catalog)
  socket.on('message', (raw, binary) => {
    assert(!binary)
    if (raw.toString() !== '{"type":"pulse"}') messages.push(raw.toString())
  })
  const closing = once(socket, 'close').then(([code]) => Number(code))
  const send = (message: object) => socket.send(JSON.stringify(message))
  async function next() {
    const signal = AbortSignal.timeout(4000)
    while (!messages.length) await once(socket, 'message', { signal })
    return messages.shift()!
  }
  async function route(locked = false) {
    const value: unknown = JSON.parse(await next())
    assert(validVisitRoute(value, locked))
    return value
  }
  async function room() {
    const session = read(await next())
    assert(session?.type === 'session')
    send({ type: 'session-ack' })
    const event = read(await next())
    assert(event?.type === 'state')
    return { token: session.token, id: event.selfId, room: event.room }
  }
  return { socket, messages, closing, send, next, route, room }
}

async function setup(t: TestContext, access: Access = { accountsOnly: false }, size = 1, nextMap?: 'coop' | 'duel') {
  const mail: string[] = []
  const tokens: string[] = []
  let revoked = 0
  let elapsed = 0
  const accounts = createAccounts({ deliver: async message => { mail.push(message.code) }, clock: () => performance.now() + elapsed })
  const operator = await listenCommunity({ catalog, accounts: {
    resolve: accounts.resolve,
    handle(value, token) {
      const result = accounts.handle(value, token)
      if (result.type === 'session') tokens.push(result.token)
      if (result.type === 'revoked') revoked++
      return result
    }
  } })
  const sockets = new Set<WebSocket>()
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await operator.close()
    accounts.close()
  })
  const { owner, offer, games, desktop } = await dedicated(t)
  if (nextMap) {
    owner.send({ type: 'queue-add', gameId: 'example', mapId: nextMap, position: 'end' })
    await owner.state('lobby')
  }
  const host = await operator.publish(new AbortController().signal, offer()!, access)
  assert(host)
  await owner.state('lobby')
  const server = host.refresh()!
  const party = await lobby(t, size, undefined, (http, catalog, source) => attachRooms(http, catalog, source, [], operator))
  const origin = 'http://' + party.host
  const url = 'ws://' + party.host + '/visit?revision='
  function raw(options: ClientOptions = {}, revision = catalog.revision) {
    const socket = new WebSocket(url + revision, { origin, headers: { Cookie: 'sample=unrelated' }, ...options })
    sockets.add(socket)
    return socket
  }
  async function open(options?: ClientOptions, revision?: string) {
    const socket = raw(options, revision)
    const result = inbox(socket)
    await once(socket, 'open')
    return result
  }
  const hello = { type: 'visit', server, name: 'Kestrel', choice: 'play', operator: operator.origin }
  const home = () => state(party.clients, 'lobby')
  async function propose() {
    party.leader.send({ type: 'propose', server })
    const room = await home()
    assert(room.proposal)
    return room.proposal.id
  }
  async function answer(client: Client, id: string, choice: 'play' | 'watch', request = 1) {
    client.send({ type: 'answer', id, choice, request })
    const event = await client.next()
    assert(!(event instanceof Uint8Array) && event.type === 'visit')
    assert.equal(event.request, request)
    const room = await home()
    const name = room.players.find(player => player.id === client.id)!.name
    return { ...hello, choice, name, party: { id, ticket: event.ticket } }
  }
  async function page(challenge: string, expected = 200) {
    const tab = randomBytes(32).toString('hex')
    async function post(data: object, status = 200) {
      const response = await fetch(operator.origin + '/access', {
        headers: { Origin: operator.origin, 'Content-Type': 'application/json', Cookie: 'sample=unrelated' },
        method: 'POST', body: JSON.stringify({ ...data, tab })
      })
      assert.equal(response.status, status)
      return response.json()
    }
    const prompt = await post({ open: challenge }, expected)
    return { prompt, submit: (step: string, turn: number, value: string, status?: number) => post({ step, turn, value }, status) }
  }
  return { raw, open, accounts, tokens, mail, page, operator, host, owner, party, hello, server,
    propose, home, answer, games, desktop, revocations: () => revoked, advanceMailbox: () => { elapsed += 60_001 } }
}

test('the lobby accepts its own origin only and binds each route to its exact release and operator', async t => {
  const { raw, open, hello, operator } = await setup(t)
  const invalid: ClientOptions[] = [
    { origin: operator.origin }, { origin: 'null' }, { origin: undefined },
    { headers: { Host: 'localhost:8000' } }, { headers: { Authorization: 'Bearer fixture' } },
    { headers: { 'Sec-Fetch-Site': 'cross-site' } }
  ]
  for (const options of invalid) {
    const ws = raw(options)
    await assert.rejects(once(ws, 'open'), /Unexpected server response/)
  }
  assert.equal(await (await open(undefined, 's'.repeat(64))).closing, 4001)
  for (const payload of [
    { ...hello, operator: operator.origin + '/' }, { ...hello, account: 'untrusted' }, { type: 'create', name: 'Another' },
    { type: 'recover', key: 'short' }, { ...hello, password }, 'bad json', ' '.repeat(4100), new Uint8Array([1])
  ]) {
    const channel = await open()
    if (typeof payload === 'string' || payload instanceof Uint8Array) channel.socket.send(payload)
    else channel.send(payload)
    assert.equal(await channel.closing, visitFailure.refused)
  }
  const unknown = await open()
  unknown.send({ type: 'recover', key: 'S'.repeat(43) })
  assert.equal(await unknown.closing, visitFailure.gone)
})

test('a wildcard lobby can still play privately but cannot propose a server or open a visitor socket', async t => {
  const { party, operator, server, raw } = await setup(t)
  const start = t.mock.method(operator, 'startGroup')
  const bound = party.server.address()
  assert(bound && typeof bound === 'object')
  // Keep the actual listener on loopback throughout.
  const wildcard = t.mock.method(party.server, 'address', () => ({ ...bound, address: '0.0.0.0' }))
  const member = await party.connect('http://' + party.host)
  member.send({ type: 'create', name: 'Local' })
  await member.state('lobby')
  await member.rejected({ type: 'propose', server })
  await assert.rejects(once(raw(), 'open'), /Unexpected server response/)
  assert.equal(start.mock.callCount(), 0)
  wildcard.mock.restore()
  member.send({ type: 'select', gameId: 'example', mapId: 'solo' })
  assert.equal((await member.state('lobby')).mapId, 'solo')
})

test('every party pipe needs the local origin, including a member who reconnects', async t => {
  const { party, operator, server, home } = await setup(t, { accountsOnly: false }, 2)
  const start = t.mock.method(operator, 'startGroup')
  const [leader, other] = party.clients
  const outside = await party.connect()
  outside.send({ type: 'resume', token: other.token })
  await state([leader, outside], 'lobby')
  await leader.rejected({ type: 'propose', server })
  assert.equal(start.mock.callCount(), 0)
  const restored = await party.connect('http://' + party.host)
  restored.send({ type: 'resume', token: outside.token })
  party.clients[1] = restored
  await home()
  leader.send({ type: 'propose', server })
  assert((await home()).proposal)
  assert.equal(start.mock.callCount(), 1)
})

test('cancelling just as the server admits a visitor frees the place without a reconnect wait', async t => {
  const { hello, open, owner } = await setup(t)
  const visitor = await open()
  visitor.send(hello)
  const { key } = await visitor.route()
  assert.equal((await owner.state('lobby')).players.length, 2)
  // The visitor has not consumed the session or sent a room command yet.
  visitor.socket.close(4002)
  const room = await owner.state('lobby')
  assert.equal(room.players.length, 1)
  assert.deepEqual(room.disconnected, [])
  const stale = await open()
  stale.send({ type: 'recover', key })
  assert.equal(await stale.closing, visitFailure.gone)
})

test('a visitor keeps their place after losing the connection before the first acknowledgement', async t => {
  const { hello, open, owner } = await setup(t)
  const visitor = await open()
  visitor.send(hello)
  const { key } = await visitor.route()
  const session = noticeReader(catalog)(await visitor.next())
  assert(session?.type === 'session')
  const room = await owner.state('lobby')
  const id = room.players.find(player => player.id !== owner.id)!.id
  visitor.socket.terminate()
  assert.deepEqual((await owner.state('lobby')).disconnected, [id])
  const next = await open()
  next.send({ type: 'recover', key })
  assert.equal(await next.next(), '{"type":"paired"}')
  next.send({ type: 'resume', token: session.token })
  const resumed = await next.room()
  assert.equal(resumed.id, id)
  assert.notEqual(resumed.token, session.token)
  assert.deepEqual(resumed.room, await owner.state('lobby'))
})

test('a visit survives public pipe loss and rotates its room token without rejoining the party', async t => {
  const { hello, open, owner, server, party } = await setup(t)
  const first = await open()
  first.send(hello)
  const { key } = await first.route()
  const seat = await first.room()
  assert.equal(seat.room.publicServer?.id, server.id)
  assert.deepEqual(seat.room, await owner.state('lobby'))
  assert(!JSON.stringify(seat.room).includes(key))
  first.socket.terminate()
  await owner.state('lobby')
  const wrong = await open()
  wrong.send({ type: 'recover', key })
  assert.equal(await wrong.next(), '{"type":"paired"}')
  const busy = await open()
  busy.send({ type: 'recover', key })
  assert.equal(await busy.closing, visitFailure.busy)
  wrong.send({ type: 'resume', token: party.leader.token })
  assert.equal(await wrong.closing, 1008)
  const next = await open()
  next.send({ type: 'recover', key })
  assert.equal(await next.next(), '{"type":"paired"}')
  next.send({ type: 'resume', token: seat.token })
  const back = await next.room()
  assert(back.id === seat.id && back.token !== seat.token)
  assert.deepEqual(back.room, await owner.state('lobby'))
  next.send({ type: 'leave' })
  assert.equal((await owner.state('lobby')).players.length, 1)
  const stale = await open()
  stale.send({ type: 'recover', key })
  assert.equal(await stale.closing, visitFailure.gone)
})

test('group tickets are single-use, bound to name and choice, and recalled together', async t => {
  const { party, home, propose, answer, open, owner } = await setup(t, { accountsOnly: false }, 2)
  const [leader, other] = party.clients
  const id = await propose()
  const play = await answer(leader, id, 'play')
  const watch = await answer(other, id, 'watch')
  for (const change of [{ choice: 'play' }, { name: 'Wrong' }]) {
    const wrong = await open()
    wrong.send({ ...watch, ...change })
    assert.equal(await wrong.closing, visitFailure.closed)
  }
  const a = await open(), b = await open()
  for (const [channel, request] of [[a, play], [b, watch]] as const) {
    channel.send(request)
    await channel.route()
    assert.equal(await channel.next(), '{"type":"waiting"}')
    assert((await home()).proposal)
  }
  const repeat = await open()
  repeat.send(watch)
  assert.equal(await repeat.closing, visitFailure.closed)
  assert.deepEqual(await owner.drain(), [])
  leader.send({ type: 'confirm', id })
  const room = await owner.state('lobby')
  assert.deepEqual((await home()).visiting?.members, [leader.id, other.id])
  const player = await a.room(), observer = await b.room()
  assert.deepEqual(room, player.room)
  assert.deepEqual(room, observer.room)
  assert.deepEqual(room.publicServer?.watchOnly, [observer.id])
  assert.deepEqual(room.seats, [owner.id, player.id])
  leader.send({ type: 'back', id, all: true })
  assert.equal(await a.closing, 4002)
  assert.equal(await b.closing, 4002)
  assert.equal((await home()).visiting, undefined)
})

test('a refused party member can request the same role again and retry the password in the new tab', async t => {
  const { party: { leader }, home, propose, answer, open, page, owner } = await setup(t, { accountsOnly: false, password })
  const id = await propose()
  const first = await open()
  first.send(await answer(leader, id, 'play'))
  const old = await page((await first.route(true)).challenge!)
  assert((await old.submit('password', 1, 'wrong')).retry)
  assert.equal((await home()).proposal?.answers[leader.id].access, 'refused')
  await leader.rejected({ type: 'confirm', id })

  const next = await open()
  next.send(await answer(leader, id, 'play', 2))
  assert.equal(await first.closing, visitFailure.closed)
  await old.submit('password', 2, password, 410)
  const { submit } = await page((await next.route(true)).challenge!)
  assert((await submit('password', 1, 'wrong again')).retry)
  assert.equal((await home()).proposal?.answers[leader.id].access, 'refused')
  assert((await submit('password', 2, 'still wrong')).retry)
  await leader.rejected({ type: 'confirm', id })
  assert.deepEqual(await owner.drain(), [])

  assert.equal((await submit('password', 3, password)).step, 'approved')
  assert.equal(await next.next(), '{"type":"waiting"}')
  assert.equal((await home()).proposal?.answers[leader.id].access, 'approved')
  assert.deepEqual(await owner.drain(), [])
  leader.send({ type: 'confirm', id })
  assert.deepEqual((await home()).visiting?.members, [leader.id])
  const visitor = await next.room()
  assert.deepEqual((await owner.state('lobby')).seats, [owner.id, visitor.id])
})

test('the operator holds a verified session through password retry, recovery and departure', async t => {
  const { open, hello, tokens, mail, page, accounts, owner, revocations } = await setup(t, { accountsOnly: true, password })
  const channel = await open()
  channel.send({ ...hello, choice: 'watch' })
  const { challenge, key } = await channel.route(true)
  assert(challenge)
  const { prompt, submit } = await page(challenge)
  assert.equal(prompt.step, 'email')
  assert.equal((await submit('email', 1, address)).step, 'code')
  assert.equal(mail.length, 1)
  assert.equal((await submit('code', 2, mail[0])).step, 'password')
  assert.equal(tokens.length, 1)
  const attempt = await submit('password', 3, 'wrong')
  assert(attempt.retry && attempt.step === 'password' && accounts.resolve(tokens[0]))
  assert.deepEqual(await owner.drain(), [])
  assert.equal((await submit('password', 4, password)).step, 'approved')
  const seat = await channel.room()
  assert.deepEqual(seat.room.publicServer?.watchOnly, [seat.id])
  const publicView = JSON.stringify(await owner.state('lobby'))
  for (const secret of [challenge, key, tokens[0], mail[0], address, password, seat.token]) assert(!publicView.includes(secret))
  channel.socket.terminate()
  await owner.state('lobby')
  assert(accounts.resolve(tokens[0]))
  const restored = await open()
  restored.send({ type: 'recover', key })
  assert.equal(await restored.next(), '{"type":"paired"}')
  restored.send({ type: 'resume', token: seat.token })
  assert.equal((await restored.room()).id, seat.id)
  await owner.state('lobby')
  owner.send({ type: 'remove', playerId: seat.id })
  assert.equal(await restored.closing, 4002)
  assert.equal(accounts.resolve(tokens[0]), undefined)
  assert.equal(revocations(), 1)
})

test('blocking a player during a public round ends their visit and keeps their private party', async t => {
  const { open, owner, party, home, propose, answer, tokens, mail, page, accounts, hello, advanceMailbox, revocations, games } =
    await setup(t, { accountsOnly: true }, 2)
  const [leader, other] = party.clients
  const id = await propose()
  leader.send({ type: 'answer', id, choice: 'pass' })
  await home()
  const guest = await open()
  guest.send(await answer(other, id, 'play'))
  const { key, challenge } = await guest.route(true)
  const approval = await page(challenge!)
  await approval.submit('email', 1, address)
  assert.equal((await approval.submit('code', 2, mail[0])).step, 'approved')
  assert.equal(await guest.next(), '{"type":"waiting"}')
  assert.equal((await home()).proposal?.answers[other.id].access, 'approved')
  leader.send({ type: 'confirm', id })
  assert.deepEqual((await home()).visiting?.members, [other.id])
  const seat = await guest.room()
  assert.notEqual(seat.id, other.id)
  assert.deepEqual((await owner.state('lobby')).seats, [owner.id, seat.id])

  owner.send({ type: 'launch' })
  const matchId = (await owner.state('loading')).match!.id
  owner.send({ type: 'ready', matchId })
  await owner.state('loading')
  guest.send({ type: 'ready', matchId })
  await owner.state('loading')
  await owner.state('playing')
  owner.send({ type: 'remove', playerId: seat.id })
  assert.equal(await guest.closing, 4002)
  const remaining = await owner.state('playing')
  assert.deepEqual(remaining.seats, [owner.id])
  assert.equal(remaining.match?.id, matchId)
  assert.deepEqual(games[0].events, ['lost ' + seat.id])
  assert(!accounts.resolve(tokens[0]))
  const back = await home()
  assert.equal(back.visiting, undefined)
  assert.equal(back.code, party.code)
  assert.deepEqual(back.seats, [leader.id, other.id])

  const recovery = await open()
  recovery.send({ type: 'recover', key })
  assert.equal(await recovery.closing, visitFailure.gone)
  // Sign in again with a fresh session and a different name and role on the same rotation.
  advanceMailbox()
  const again = await open()
  again.send({ ...hello, choice: 'watch', name: 'Another' })
  const retry = await page((await again.route(true)).challenge!)
  await retry.submit('email', 1, address)
  assert.equal(mail.length, 2)
  await retry.submit('code', 2, mail[1], 403)
  assert.equal(await again.closing, visitFailure.refused)
  assert.equal(tokens.length, 2)
  assert(!accounts.resolve(tokens[1]))
  assert.equal(revocations(), 2)
  assert.deepEqual(await owner.drain(), [])
})

test('a map change during sign-in ends the old route instead of asking for a password retry', async t => {
  const { open, hello, tokens, mail, page, accounts, owner, host, games, revocations } =
    await setup(t, { accountsOnly: true, password }, 1, 'coop')
  const channel = await open()
  channel.send(hello)
  const { submit } = await page((await channel.route(true)).challenge!)
  await submit('email', 1, address)
  await submit('code', 2, mail[0])
  assert((await submit('password', 3, 'wrong')).retry)
  await play([owner])
  games[0].output.finish({})
  assert.equal((await owner.state('lobby')).mapId, 'coop')
  assert.deepEqual(await submit('password', 4, password, 410), { reason: 'changed' })
  assert.equal(await channel.closing, visitFailure.changed)
  assert.equal(revocations(), 1)
  assert(!accounts.resolve(tokens[0]))
  assert.equal(host.refresh()?.players, 1)
  assert.deepEqual(channel.messages, [])
})

test('a verified party approval releases its account once even when cancelled before admission', async t => {
  const { open, party, mail, tokens, page, accounts, home, propose, answer, revocations, owner } =
    await setup(t, { accountsOnly: true })
  const id = await propose()
  const channel = await open()
  channel.send(await answer(party.leader, id, 'play'))
  const { submit } = await page((await channel.route(true)).challenge!)
  await submit('email', 1, address)
  assert.equal((await submit('code', 2, mail[0])).step, 'approved')
  assert.equal(await channel.next(), '{"type":"waiting"}')
  assert.equal((await home()).proposal?.answers[party.leader.id].access, 'approved')
  assert(accounts.resolve(tokens[0]))
  assert.equal(revocations(), 0)
  party.leader.send({ type: 'cancel-proposal', id })
  assert(!(await home()).proposal)
  assert.equal(await channel.closing, visitFailure.closed)
  assert.equal(revocations(), 1)
  assert(!accounts.resolve(tokens[0]))
  assert.deepEqual(await owner.drain(), [])
})

test('a full server declines solo play before sign-in while still accepting watchers', async t => {
  const { open, page, hello, owner, host } = await setup(t, { accountsOnly: false, password }, 1, 'duel')
  const player = await open()
  player.send(hello)
  const { submit } = await page((await player.route(true)).challenge!)
  await submit('password', 1, password)
  await player.room()
  await owner.state('lobby')
  assert.equal(host.refresh()?.players, 2)
  const late = await open()
  late.send(hello) // The listing the client saw still had one free place.
  assert.equal(await late.closing, visitFailure.full)
  assert.deepEqual(late.messages, [])
  const watch = await open()
  watch.send({ ...hello, choice: 'watch' })
  assert((await watch.route(true)).challenge)
})

test('a solo player who lost the last place can retry with the same approval and no password', async t => {
  const { open, page, hello, owner, tokens, mail, revocations, accounts } =
    await setup(t, { accountsOnly: true, password }, 1, 'duel')
  const first = await open()
  first.send(hello)
  const tab = await page((await first.route(true)).challenge!)
  await tab.submit('email', 1, address)
  await tab.submit('code', 2, mail[0])
  const second = await open()
  second.send({ ...hello, name: 'Swift' })
  const winner = await page((await second.route(true)).challenge!)
  await winner.submit('email', 1, 'second@example.invalid')
  await winner.submit('code', 2, mail[1])
  await winner.submit('password', 3, password)
  await second.room()
  assert.equal((await owner.state('lobby')).players.length, 2)

  const full = await tab.submit('password', 3, password)
  assert.equal(full.step, 'full')
  assert.equal(full.retry, false)
  assert(full.remaining > 0 && full.remaining <= 30_000)
  await tab.submit('password', 3, password, 409)
  await tab.submit('full', 4, password, 400)
  const stillFull = await tab.submit('full', 4, '')
  assert.equal(stillFull.step, 'full')
  assert(stillFull.remaining <= full.remaining)
  assert.equal(revocations(), 0)
  second.send({ type: 'leave' })
  assert.equal((await owner.state('lobby')).players.length, 1)
  assert.deepEqual(await tab.submit('full', 5, ''), { step: 'approved' })
  const arrived = await first.room()
  assert.equal(arrived.room.players.length, 2)
  assert.deepEqual(await owner.state('lobby'), arrived.room)
  assert(accounts.resolve(tokens[0]))
  assert.equal(tokens.length, 2)
  await tab.submit('full', 5, '', 410)
  first.send({ type: 'leave' })
  assert.equal((await owner.state('lobby')).players.length, 1)
  assert.equal(revocations(), 2)
})

test('a permit that expires while the server is full closes the visit without refusing the account', async t => {
  const { open, page, hello, owner, tokens, mail, revocations, accounts } =
    await setup(t, { accountsOnly: true }, 1, 'duel')
  const first = await open()
  first.send(hello)
  const tab = await page((await first.route(true)).challenge!)
  await tab.submit('email', 1, address)
  const second = await open()
  second.send({ ...hello, name: 'Swift' })
  const winner = await page((await second.route(true)).challenge!)
  await winner.submit('email', 1, 'second@example.invalid')
  await winner.submit('code', 2, mail[1])
  await second.room()
  assert.equal((await owner.state('lobby')).players.length, 2)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const full = await tab.submit('code', 2, mail[0])
  assert.equal(full.step, 'full')
  assert(accounts.resolve(tokens[1]))
  t.mock.timers.tick(30_001)
  t.mock.timers.reset()
  assert.equal(await first.closing, visitFailure.closed)
  assert.equal(revocations(), 1)
  assert(!accounts.resolve(tokens[1]) && accounts.resolve(tokens[0]))
  await tab.submit('full', 3, '', 410)
  assert.deepEqual(first.messages, [])
  assert.deepEqual(await owner.drain(), [])
})

test('a watcher can wait for the owner without repeating the account check', async t => {
  const { open, page, hello, owner, desktop, mail, tokens } = await setup(t, { accountsOnly: true })
  const watcher = await open()
  watcher.send({ ...hello, choice: 'watch' })
  const tab = await page((await watcher.route(true)).challenge!)
  await tab.submit('email', 1, address)
  owner.socket.terminate()
  await once(owner.socket, 'close')
  const wait = await tab.submit('code', 2, mail[0])
  assert.equal(wait.step, 'reconnecting')
  assert.equal(wait.choice, 'watch')
  const back = await desktop()
  back.send({ type: 'resume', token: owner.token })
  await back.state('lobby')
  assert.deepEqual(await tab.submit('reconnecting', 3, ''), { step: 'approved' })
  const { id, room } = await watcher.room()
  assert.deepEqual(room.spectators, [id])
  assert.equal(tokens.length, 1)
})

test('solo visitors get no access challenge while the owner is reconnecting', async t => {
  const { open, page, hello, owner, desktop } = await setup(t, { accountsOnly: false, password })
  const witness = await open()
  witness.send(hello)
  const { submit } = await page((await witness.route(true)).challenge!)
  await submit('password', 1, password)
  await witness.room()
  await owner.state('lobby')
  owner.socket.terminate()
  assert.deepEqual(JSON.parse(await witness.next()).room.disconnected, [owner.id])
  for (const choice of ['play', 'watch']) {
    const late = await open()
    late.send({ ...hello, choice })
    const first = await Promise.race([late.closing, once(late.socket, 'message').then(() => 'challenge')])
    assert.equal(first, visitFailure.reconnecting)
    assert.deepEqual(late.messages, [])
  }
  const back = await desktop()
  back.send({ type: 'resume', token: owner.token })
  await back.state('lobby')
  const visitor = await open()
  visitor.send({ ...hello, choice: 'watch' })
  assert((await visitor.route(true)).challenge)
})

test('an unclaimed access link times out and releases its pending socket', async t => {
  const { open, page, hello, owner } = await setup(t, { accountsOnly: false, password })
  const channel = await open()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  channel.send(hello)
  const { challenge } = await channel.route(true)
  t.mock.timers.tick(90_001)
  t.mock.timers.reset()
  assert.equal(await channel.closing, visitFailure.closed)
  assert.deepEqual(await owner.drain(), [])
  assert(challenge)
  await page(challenge, 410)
})

test('cancelling a party proposal during sign-in releases the verified session', async t => {
  const { open, party, tokens, mail, page, accounts, owner, home, propose, answer } =
    await setup(t, { accountsOnly: true, password })
  const id = await propose()
  const channel = await open()
  channel.send(await answer(party.leader, id, 'play'))
  const { challenge } = await channel.route(true)
  const { submit } = await page(challenge!)
  await submit('email', 1, address)
  await submit('code', 2, mail[0])
  assert(accounts.resolve(tokens[0]))
  party.leader.send({ type: 'cancel-proposal', id })
  assert(!(await home()).proposal)
  assert.equal(await channel.closing, visitFailure.closed)
  assert(!accounts.resolve(tokens[0]))
  await submit('password', 3, password, 410)
  assert.deepEqual(await owner.drain(), [])
})

test('the host receives no credentials and a disconnected party member releases a held approval', async t => {
  const { open, party, page, owner, home, propose, answer } = await setup(t, { accountsOnly: false, password })
  const id = await propose()
  const channel = await open()
  channel.send(await answer(party.leader, id, 'play'))
  const { challenge } = await channel.route(true)
  const { submit } = await page(challenge!)
  assert((await submit('password', 1, 'wrong')).retry)
  const progress = async () => (await home()).proposal!.answers[party.leader.id].access
  assert.equal(await progress(), 'refused')
  assert.equal((await submit('password', 2, password)).step, 'approved')
  assert.equal(await channel.next(), '{"type":"waiting"}')
  assert.equal(await progress(), 'approved')
  channel.socket.terminate()
  assert.equal(await progress(), 'needed')
  await party.leader.rejected({ type: 'confirm', id })
  assert.deepEqual(await owner.drain(), [])
})

test('final access refusal closes the waiting route without leaking a room or recovery key', async t => {
  const { open, hello, owner, page } = await setup(t, { accountsOnly: false, password })
  const channel = await open()
  channel.send(hello)
  const { challenge, key } = await channel.route(true)
  const { submit } = await page(challenge!)
  for (let turn = 1; turn <= 3; turn++) await submit('password', turn, 'wrong', turn === 3 ? 403 : 200)
  assert.equal(await channel.closing, visitFailure.refused)
  assert.deepEqual(channel.messages, [])
  assert.deepEqual(await owner.drain(), [])
  const stale = await open()
  stale.send({ type: 'recover', key })
  assert.equal(await stale.closing, visitFailure.gone)
})

test('no room command can race the access check and no late link can restore it', async t => {
  const { open, hello, owner, page, operator, host } = await setup(t, { accountsOnly: false, password })
  const channel = await open()
  channel.send(hello)
  const { submit } = await page((await channel.route(true)).challenge!)
  channel.send({ type: 'create', name: 'Other' })
  assert.equal(await channel.closing, visitFailure.refused)
  await submit('password', 1, password, 410)
  assert.deepEqual(await owner.drain(), [])
  const next = await open()
  next.send(hello)
  await next.route(true)
  host.close()
  assert.equal(await next.closing, visitFailure.gone)
  const silent = await open()
  const closing = operator.close()
  assert.equal(await silent.closing, visitFailure.gone)
  await closing
})
