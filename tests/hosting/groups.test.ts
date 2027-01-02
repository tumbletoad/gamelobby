import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { listenDirectory } from '../../relay/directory/service'
import { createGroups } from '../../relay/hosting/groups'
import { createHosting } from '../../relay/hosting/service'
import type { Guest } from '../../relay/hosting/publication'
import { parseCommand } from '../../server/room/commands'
import { attachRooms } from '../../server/rooms'
import { advanceDelay, launchBlocker, selectionKey } from '../../shared/protocol'
import { connectRoom, type VisitInvitation } from '../../web/network'
import { readNotice } from '../../web/network/validate'
import { takeInvitation } from '../../web/network/visits'
import { catalog, lobby, play, state, type Client } from '../rooms/support.ts'
import { dedicated } from '../rooms/visitors.ts'

async function setup(t: TestContext, count = 3, map = 'solo', password?: string) {
  const { owner, offer, pipe, desktop } = await dedicated(t, map)
  const directory = await listenDirectory({ catalog, approve: () => undefined })
  t.after(directory.close)
  const hosting = createHosting({ catalog, directory })
  t.after(hosting.close)
  const published = await hosting.publish(new AbortController().signal, offer()!, { accountsOnly: false, password })
  assert(published)
  await owner.state('lobby')
  const { refresh } = published
  const server = refresh()!
  const groups = createGroups(catalog, hosting)
  t.after(groups.close)
  const party = await lobby(t, count, undefined, (server, catalog, source) =>
    attachRooms(server, catalog, source, [], groups.start))
  const { clients, leader } = party
  const home = () => state(clients, 'lobby')
  const visitors = new Map<string, Guest>()
  async function propose() {
    leader.send({ type: 'propose', server })
    const room = await home()
    assert(room.proposal)
    assert.deepEqual(room.proposal.server, refresh())
    return room.proposal.id
  }
  async function answer(client: Client, id: string, choice: 'play' | 'watch', request?: number) {
    client.send({ type: 'answer', id, choice, request })
    const event = await client.next()
    assert(!(event instanceof Uint8Array) && event.type === 'visit')
    assert.equal(event.id, id)
    assert.equal(event.request, request ?? 0)
    const room = await home()
    const name = room.players.find(p => p.id === client.id)!.name
    const expected = { server, choice, name }
    assert.deepEqual(room.proposal?.answers[client.id], { choice, access: 'needed' })
    assert(!JSON.stringify(room).includes(event.ticket))
    const { ticket } = event
    const joined = (guest: Guest) => { visitors.set(client.id, guest) }
    assert(!groups.claim(ticket, randomUUID(), expected, joined))
    assert(!groups.claim(ticket, id, { ...expected, choice: choice === 'play' ? 'watch' : 'play' }, joined))
    assert(!groups.claim(ticket, id, { ...expected, name: 'Another' }, joined))
    assert(!groups.claim(ticket, id, { ...expected, server: { ...server, password: !server.password } }, joined))
    const entry = groups.claim(ticket, id, expected, joined)
    assert(entry)
    assert(!groups.claim(ticket, id, expected, joined))
    return entry
  }
  function visitor() {
    const session = new AbortController()
    const user = hosting.visitor('local', session.signal)
    assert(user)
    return { session, user }
  }
  async function approve(client: Client, id: string, choice: 'play' | 'watch' = 'play') {
    const entry = await answer(client, id, choice)
    const { client: guest, arrival } = await pipe('Ignored')
    const { session, user } = visitor()
    assert(await entry.approve(user, arrival.socket, password))
    assert.equal((await home()).proposal?.answers[client.id].access, 'approved')
    assert.equal(guest.token, '')
    return { entry, guest, session }
  }
  return { ...party, home, propose, answer, approve, visitor, visitors, owner, pipe, lobbyServer: party.server, server, published, groups, hosting, desktop }
}

test('a direct group service declines visits from a wildcard lobby', async t => {
  const { connect, host, lobbyServer, server } = await setup(t, 1)
  const bound = lobbyServer.address()
  assert(bound && typeof bound === 'object')
  // Only the reported address changes. All traffic stays on loopback.
  t.mock.method(lobbyServer, 'address', () => ({ ...bound, address: '0.0.0.0' }))
  const member = await connect('http://' + host)
  member.send({ type: 'create', name: 'Local' })
  await member.state('lobby')
  await member.rejected({ type: 'propose', server })
})

test('a direct group service rechecks every member on resume before issuing invitations', async t => {
  const { clients, connect, host, leader, server, home, propose } = await setup(t, 2)
  const other = await connect()
  other.send({ type: 'resume', token: clients[1].token })
  clients[1] = other
  await home()
  await leader.rejected({ type: 'propose', server })
  const local = await connect('http://' + host)
  local.send({ type: 'resume', token: other.token })
  clients[1] = local
  await home()
  await propose()
})

test('the leader can stay home, send friends together and recall them without losing anyone’s private seat', async t => {
  const { clients, leader, server, propose, home, owner, approve, code, visitors } = await setup(t)
  const [, b, c] = clients
  await b.rejected({ type: 'propose', server })
  leader.send({ type: 'select', gameId: 'example', mapId: 'sides' })
  const before = await home()
  const id = await propose()
  await leader.rejected({ type: 'propose', server })
  await leader.rejected({ type: 'confirm', id })
  await b.rejected({ type: 'cancel-proposal', id })
  await c.rejected({ type: 'confirm', id })
  await b.rejected({ type: 'answer', id: randomUUID(), choice: 'play' })
  leader.send({ type: 'answer', id, choice: 'pass' })
  assert.deepEqual((await home()).proposal?.answers[leader.id], { choice: 'pass' })
  const player = await approve(b, id), watcher = await approve(c, id, 'watch')
  assert.deepEqual(await owner.drain(), [])
  leader.send({ type: 'confirm', id })
  const publicRoom = await state([owner, player.guest, watcher.guest], 'lobby')
  assert.deepEqual(publicRoom.players.map(p => p.name), ['Owner', 'Guest 1', 'Guest 2'])
  assert.deepEqual(publicRoom.publicServer?.watchOnly, [watcher.guest.id])
  assert.deepEqual(publicRoom.seats, [owner.id, player.guest.id])
  assert(!JSON.stringify(publicRoom).includes(code))
  for (const client of clients) assert(!JSON.stringify(publicRoom).includes(client.id))
  const away = await home()
  assert(!away.proposal)
  assert.deepEqual(away.visiting, { id, server, members: [b.id, c.id] })
  assert.deepEqual(away.seats, before.seats)
  assert.match(launchBlocker(away, catalog.games[0].maps.find(map => map.id === 'sides')!), /Bring the party back/)
  await leader.rejected({ type: 'launch' })
  await leader.rejected({ type: 'confirm', id })
  await b.rejected({ type: 'back', id, all: true })
  b.send({ type: 'back', id })
  assert.deepEqual((await home()).visiting?.members, [c.id])
  assert(visitors.get(b.id)!.signal.aborted)
  assert(!visitors.get(c.id)!.signal.aborted)
  await state([owner, watcher.guest], 'lobby')
  leader.send({ type: 'back', id, all: true })
  const returned = await home()
  assert(!returned.visiting)
  assert.deepEqual(returned.players, before.players)
  assert.deepEqual(returned.queue, before.queue)
  assert.deepEqual(returned.seats, before.seats)
  assert.equal(returned.code, code)
  assert.equal((await owner.state('lobby')).players.length, 1)
})

test('a personal return can reach the party after the public connection has already left', async t => {
  const { leader, clients, propose, home, approve, owner } = await setup(t, 2)
  const friend = clients[1]
  const id = await propose()
  leader.send({ type: 'answer', id, choice: 'pass' })
  await home()
  const { guest } = await approve(friend, id)
  leader.send({ type: 'confirm', id })
  await state([owner, guest], 'lobby')
  assert.deepEqual((await home()).visiting?.members, [friend.id])
  guest.send({ type: 'leave' })
  assert(!(await home()).visiting)
  friend.send({ type: 'back', id })
  assert.deepEqual(await friend.drain(), [], 'the player is home already')

  const next = await propose()
  friend.send({ type: 'back', id })
  assert.deepEqual(await friend.drain(), [], 'the earlier return does not disturb the next invitation')
  await leader.rejected({ type: 'back', id, all: true })
  await friend.rejected({ type: 'back', id, all: true })
  leader.send({ type: 'cancel-proposal', id: next })
  assert(!(await home()).proposal)
})

test('changing a choice discards the old permission even on a return to the same role', async t => {
  const { leader, propose, answer, visitor, home, pipe } = await setup(t, 1)
  const id = await propose()
  const { user } = visitor()
  const { arrival } = await pipe('Friend')
  let previous: AbortSignal | undefined
  for (let n = 1; n <= 8; n++) {
    const entry = await answer(leader, id, n % 2 ? 'watch' : 'play', n)
    if (previous) assert(previous.aborted)
    previous = entry.signal
    assert(await entry.approve(user, arrival.socket))
    assert.equal((await home()).proposal?.answers[leader.id].access, 'approved')
  }
  const last = await answer(leader, id, 'play', 9)
  assert(previous?.aborted)
  assert(await last.approve(user, arrival.socket))
  await home()
  last.disconnect()
  assert(last.signal.aborted)
  assert.equal((await home()).proposal?.answers[leader.id].access, 'needed')
  assert(!await last.approve(user, arrival.socket))
  await leader.rejected({ type: 'confirm', id })
  leader.send({ type: 'cancel-proposal', id })
  assert(!(await home()).proposal)
})

test('failed access is private and can be retried, cancellation revokes the outstanding pipe', async t => {
  const password = 'Synthetic entry only'
  const { leader, propose, answer, visitor, home, pipe } = await setup(t, 1, 'solo', password)
  const id = await propose()
  const entry = await answer(leader, id, 'play')
  const { user } = visitor()
  const { arrival } = await pipe('Friend')
  assert(!await entry.approve(user, arrival.socket, 'mistake'))
  const room = await home()
  assert.equal(room.proposal?.answers[leader.id].access, 'refused')
  assert(!JSON.stringify(room).includes(password))
  await leader.rejected({ type: 'confirm', id })
  assert(await entry.approve(user, arrival.socket, password))
  assert.equal((await home()).proposal?.answers[leader.id].access, 'approved')
  leader.send({ type: 'cancel-proposal', id })
  assert(!(await home()).proposal)
  assert(entry.signal.aborted)
  assert(!await entry.approve(user, arrival.socket, password))
})

test('a change in membership, profile or connection invalidates pending visits', async t => {
  const { clients, connect, host, leader, propose, approve, code, home, server } = await setup(t, 1)
  let id = await propose()
  const first = await approve(leader, id)
  const other = await connect('http://' + host)
  other.send({ type: 'join', name: 'Guest', code })
  clients.push(other)
  assert(!(await home()).proposal)
  assert(first.entry.signal.aborted)
  id = await propose()
  const second = await approve(other, id)
  other.send({ type: 'rename', name: 'Changed' })
  assert(!(await home()).proposal)
  assert(second.entry.signal.aborted)
  id = await propose()
  const third = await approve(other, id)
  other.socket.terminate()
  assert(!(await leader.state()).proposal)
  assert(third.entry.signal.aborted)
  await leader.rejected({ type: 'propose', server })
  const restored = await connect('http://' + host)
  restored.send({ type: 'resume', token: other.token })
  clients[1] = restored
  await home()
  id = await propose()
  const fourth = await approve(restored, id)
  leader.send({ type: 'cancel-proposal', id })
  assert(!(await home()).proposal)
  assert(fourth.entry.signal.aborted)
})

test('the leader must cancel a proposal before launching and the stopped countdown stays stopped', async t => {
  const { clients, games, leader, home, server, approve } = await setup(t, 2)
  leader.send({ type: 'queue-add', gameId: 'example', mapId: 'duel', position: 'end' })
  await home()
  leader.send({ type: 'auto-next', enabled: true })
  await home()
  await play(clients)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  games[0].output.finish({})
  const countdown = await home()
  assert(countdown.advanceAt)
  leader.send({ type: 'propose', server })
  const asked = await home()
  assert(asked.proposal)
  const { id } = asked.proposal
  assert.equal(asked.advanceAt, undefined)
  assert.equal(asked.autoNext, true)
  const approval = await approve(clients[1], id)
  // Even a Launch already on the way when the question opened must leave the approval alone.
  leader.send({ type: 'launch', expected: selectionKey(countdown, { type: 'launch' }) })
  const reply = await leader.next()
  assert(!(reply instanceof Uint8Array) && reply.type === 'error')
  assert.equal(reply.message, launchBlocker(asked, catalog.games[0].maps.find(map => map.id === 'duel')!))
  assert.match(reply.message, /Cancel.*invitation/)
  assert(!approval.entry.signal.aborted)
  t.mock.timers.tick(advanceDelay + 1)
  assert.deepEqual(await leader.drain(), [])
  leader.send({ type: 'cancel-proposal', id })
  const cancelled = await home()
  assert(approval.entry.signal.aborted)
  assert.equal(cancelled.proposal, undefined)
  assert.equal(cancelled.advanceAt, undefined)
  assert.equal(cancelled.autoNext, true)
  assert.deepEqual(cancelled.queue, countdown.queue)
  await leader.rejected({ type: 'confirm', id })
  t.mock.timers.tick(advanceDelay + 1)
  assert.deepEqual(await leader.drain(), [])
  t.mock.timers.reset()
  leader.send({ type: 'launch' })
  assert.equal((await state(clients, 'loading')).match?.mapId, 'duel')
})

test('a full party can change one role and retry without leaving anyone behind', async t => {
  const { leader, clients, propose, home, owner, approve } = await setup(t, 2, 'duel')
  const id = await propose()
  const a = await approve(leader, id)
  const b = await approve(clients[1], id)
  await leader.rejected({ type: 'confirm', id })
  assert(!a.guest.token && !b.guest.token)
  assert.deepEqual(await owner.drain(), [])
  const watch = await approve(clients[1], id, 'watch')
  assert(b.entry.signal.aborted)
  leader.send({ type: 'confirm', id })
  const joined = await state([owner, a.guest, watch.guest], 'lobby')
  assert.deepEqual(joined.seats, [owner.id, a.guest.id])
  assert.deepEqual((await home()).visiting?.members, clients.map(c => c.id))
  owner.send({ type: 'remove', playerId: watch.guest.id })
  assert.deepEqual((await home()).visiting?.members, [leader.id])
  assert.deepEqual((await state([owner, a.guest], 'lobby')).seats, joined.seats)
})

test('a private reconnect keeps the visit, a leadership change transfers recall without expelling anyone', async t => {
  const { leader, clients, connect, host, propose, home, owner, approve, visitors } = await setup(t, 2)
  const id = await propose()
  const a = await approve(leader, id)
  const b = await approve(clients[1], id)
  leader.send({ type: 'confirm', id })
  await state([owner, a.guest, b.guest], 'lobby')
  const visiting = (await home()).visiting
  const other = clients[1]
  other.socket.terminate()
  assert.deepEqual((await leader.state()).visiting, visiting)
  const restored = await connect('http://' + host)
  restored.send({ type: 'resume', token: other.token })
  clients[1] = restored
  assert.deepEqual((await home()).visiting, visiting)
  leader.send({ type: 'leave' })
  const remaining = await restored.state('lobby')
  assert.equal(remaining.hostId, restored.id)
  assert.deepEqual(remaining.visiting?.members, [restored.id])
  restored.send({ type: 'back', id, all: true })
  assert(!(await restored.state()).visiting)
  assert(!visitors.get(leader.id)!.signal.aborted)
  assert(visitors.get(restored.id)!.signal.aborted)
  assert.deepEqual((await state([owner, a.guest], 'lobby')).seats, [owner.id, a.guest.id])
})

test('an operator session ending before confirmation cannot leave a permanent approved answer', async t => {
  const { leader, propose, approve, owner } = await setup(t, 1)
  const id = await propose()
  const { entry, guest, session } = await approve(leader, id)
  session.abort()
  leader.send({ type: 'confirm', id })
  const events = [await leader.next(), await leader.next()]
  assert(events.some(e => !(e instanceof Uint8Array) && e.type === 'error'))
  assert(events.some(e => !(e instanceof Uint8Array) && e.type === 'state' && !e.room.proposal && !e.room.visiting))
  assert(entry.signal.aborted)
  assert(!guest.token)
  assert.deepEqual(await owner.drain(), [])
})

test('private commands, member tickets and visiting rosters accept only the documented fields', async t => {
  const { server, leader, home, propose } = await setup(t, 1)
  const id = await propose()
  for (const command of [
    { type: 'propose', server, password: 'secret' },
    { type: 'propose', server: { ...server, account: 'member' } },
    { type: 'answer', id, choice: 'play', playerId: leader.id },
    { type: 'answer', id, choice: 'pass', request: 1 },
    { type: 'answer', id, choice: 'watch', request: -1 },
    { type: 'answer', id, choice: 'play', request: 1.2 },
    { type: 'confirm', id, ticket: 'x'.repeat(43) },
    { type: 'cancel-proposal', id: 'foreign' },
    { type: 'back', id, all: false }
  ]) assert.equal(parseCommand(JSON.stringify(command), catalog), null)
  const read = (event: unknown) => readNotice(catalog, JSON.stringify(event))
  const ticket = { type: 'visit', ticket: 'x'.repeat(43), id, request: 4 }
  assert.deepEqual(read(ticket), ticket)
  for (const extra of [{ ticket: 'short' }, { request: -1 }, { id: 'other' }, { request: 0.1 }, { password: 'a' }]) {
    assert(!read({ ...ticket, ...extra }))
  }
  leader.send({ type: 'answer', choice: 'pass', id })
  const room = await home()
  const visiting = { id, server, members: [leader.id] }
  const notice = (value: object) => read({ type: 'state', selfId: leader.id, room: { ...room, proposal: undefined, ...value } })
  assert(notice({ visiting }))
  assert(!notice({ visiting, proposal: room.proposal }))
  for (const extra of [{ members: [] }, { members: [randomUUID()] }, { members: [leader.id, leader.id] },
    { ticket: ticket.ticket }, { server: { ...server, host: 'local' } }]) assert(!notice({ visiting: { ...visiting, ...extra } }))
})

test('withdrawing the listing cancels pending access even when the party is idle', async t => {
  const { leader, propose, home, approve, published } = await setup(t, 1)
  const id = await propose()
  const { entry } = await approve(leader, id)
  published.close()
  assert(!(await home()).proposal)
  assert(entry.signal.aborted)
  await leader.rejected({ type: 'confirm', id })
})

test('sitting out uses room capacity and a freed place admits the unchanged group', async t => {
  const { leader, clients, home, approve, propose, pipe, server, visitor, hosting, owner } = await setup(t, 2)
  const others = []
  for (let i = 0; i < 62; i++) others.push(await pipe('Watching ' + i))
  const permits = await Promise.all(others.map(({ arrival }) =>
    visitor().user.approve(server, { ...arrival, spectator: true })))
  assert(permits.every(item => item !== undefined))
  const result = hosting.join(server, permits)
  assert(result.ok)
  const audience = [owner, ...others.map(item => item.client)]
  const { client } = others[0]
  await state(audience, 'lobby')
  client.send({ type: 'spectate', spectating: false })
  const waiting = await state(audience, 'lobby')
  assert.equal(waiting.players.length, 63)
  assert.equal(waiting.spectators.length, 61)
  const id = await propose()
  const a = await approve(leader, id, 'watch'), b = await approve(clients[1], id, 'watch')
  await leader.rejected({ type: 'confirm', id })
  assert(!a.entry.signal.aborted && !b.entry.signal.aborted)
  assert(!a.guest.token && !b.guest.token)
  result.visits.at(-1)!.leave()
  audience.pop()
  await state(audience, 'lobby')
  leader.send({ type: 'confirm', id })
  assert.equal((await home()).visiting?.members.length, 2)
  assert.equal((await state([owner, a.guest, b.guest], 'lobby')).players.length, 64)
  // The old row still shows room, but people sitting out also use a connection.
  assert.deepEqual(hosting.inspect(server, 'watch'), { ok: false, reason: 'full' })
  assert.deepEqual(hosting.inspect(server, 'play'), { ok: false, reason: 'full' })
})

test('replacing a choice waits for the discarded access check without counting a failed attempt', async t => {
  const { leader, home, answer, propose, pipe, visitor } = await setup(t, 1)
  const id = await propose()
  const first = await answer(leader, id, 'play')
  const { arrival } = await pipe('Friend')
  const { user } = visitor()
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  const checking = first.approve({ ...user, approve: async (...args) => {
    await pause
    return user.approve(...args)
  } }, arrival.socket)
  const second = await answer(leader, id, 'watch')
  const approval = second.approve(user, arrival.socket)
  release()
  assert(!await checking)
  assert(await approval)
  assert.deepEqual((await home()).proposal?.answers[leader.id], { choice: 'watch', access: 'approved' })
})

test('a brief public host disconnect preserves private approvals for another confirmation', async t => {
  const { owner, desktop, leader, home, propose, approve, pipe, hosting, visitor, server } = await setup(t, 1)
  const witness = await pipe('Witness')
  const permit = await visitor().user.approve(server, witness.arrival)
  assert(permit && hosting.join(server, [permit]).ok)
  await state([owner, witness.client], 'lobby')
  const id = await propose()
  const pending = await approve(leader, id)
  owner.socket.terminate()
  await witness.client.state('lobby')
  leader.send({ type: 'confirm', id })
  const notice = await leader.next()
  assert(!(notice instanceof Uint8Array) && notice.type === 'error' && notice.message.includes('reconnecting'))
  assert(!pending.entry.signal.aborted && !pending.guest.token)
  const host = await desktop()
  host.send({ type: 'resume', token: owner.token })
  await state([host, witness.client], 'lobby')
  leader.send({ type: 'confirm', id })
  await state([host, witness.client, pending.guest], 'lobby')
  assert.deepEqual((await home()).visiting?.members, [leader.id])
})

test('a repeating leader cannot spend the shared proposal budget for every party', async t => {
  const { leader, home, propose, server } = await setup(t, 1)
  const now = performance.now()
  t.mock.method(performance, 'now', () => now)
  for (let i = 0; i < 8; i++) {
    const id = await propose()
    leader.send({ type: 'cancel-proposal', id })
    await home()
  }
  await leader.rejected({ type: 'propose', server })
})

test('connectRoom ignores old answers and pre-reconnect tickets, and releases a requested ticket only once', async t => {
  const { leader, home, propose, server } = await setup(t, 1)
  const id = await propose()
  leader.send({ type: 'answer', id, choice: 'pass' })
  const room = await home()
  const host = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const events = new EventEmitter()
  const seen: VisitInvitation[] = []
  const signal = AbortSignal.timeout(6000)
  const next = (event: string) => once(events, event, { signal })
  const snapshot = JSON.stringify({ type: 'state', selfId: leader.id, room })
  let peer!: WebSocket
  const requests: number[] = []
  host.on('connection', socket => {
    peer = socket
    socket.on('message', data => {
      const command = JSON.parse(data.toString())
      if (command.type === 'answer' && command.choice !== 'pass') {
        requests.push(command.request)
        if (requests.length === 2) events.emit('answers')
        if (requests.length === 3) socket.terminate()
      }
      if (command.type === 'resume') {
        socket.send(JSON.stringify({ type: 'session', token: 'z'.repeat(43) }))
        socket.send(snapshot)
        socket.send(JSON.stringify({ type: 'visit', id, ticket: 'c'.repeat(43), request: requests[2] }))
        socket.send(snapshot)
      }
    })
    if (!requests.length) {
      socket.send(JSON.stringify({ type: 'session', token: 'y'.repeat(43) }))
      socket.send(snapshot)
    }
  })
  await once(host, 'listening')
  const address = host.address()
  assert(address && typeof address === 'object')
  const first = next('state')
  let states = 0
  const browser = connectRoom(catalog, {
    onOpen() {},
    onVisit(value) { seen.push(value) },
    onEvent(event) { if (event.type === 'state') events.emit(++states === 4 ? 'restored' : 'state') },
    onClose(reason) { events.emit('error', new Error(reason)) }
  }, 'ws://127.0.0.1:' + address.port + '/ws')
  t.after(() => {
    browser.close()
    for (const client of host.clients) client.terminate()
    host.close()
  })
  await first
  const replies = next('answers')
  for (const choice of ['play', 'pass', 'play'] as const) browser.send({ type: 'answer', id, choice })
  await replies
  assert.notEqual(requests[0], requests[1])
  const received = next('state')
  for (const [i, ticket] of [[0, 'a'], [1, 'b'], [1, 'b']] as const) {
    peer.send(JSON.stringify({ type: 'visit', id, ticket: ticket.repeat(43), request: requests[i] }))
  }
  peer.send(snapshot)
  await received
  assert.deepEqual(seen, [{ id }])
  assert(!takeInvitation({ ...seen[0] }))
  assert.deepEqual(takeInvitation(seen[0]), { id, ticket: 'b'.repeat(43), choice: 'play', server, name: 'Host' })
  assert(!takeInvitation(seen[0]))
  const restored = next('restored')
  browser.send({ type: 'answer', id, choice: 'watch' })
  await restored
  assert.equal(seen.length, 1)
})

test('the 90-second deadline wakes a silent party and invalidates the operator claim', async t => {
  const { leader, propose, answer, home } = await setup(t, 1)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const id = await propose()
  const pending = await answer(leader, id, 'play')
  t.mock.timers.tick(90_001)
  await Promise.resolve()
  t.mock.timers.reset()
  assert(pending.signal.aborted)
  assert(!(await home()).proposal)
  await leader.rejected({ type: 'confirm', id })
})
