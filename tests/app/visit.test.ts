import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { visitFailure, type VisitRequest } from '../../shared/visit'
import { invitation, type VisitInvitation } from '../../web/network/visits'
import { rotationPlaces, type Room } from '../../shared/protocol'
import type { ServerListing } from '../../shared/directory'
import { catalog as sample } from '../rooms/support'

const catalog = { ...sample, revision: 'a'.repeat(64), games: sample.games.map(game => ({ ...game, version: '1.2.3' })) }
const operator = 'http://127.0.0.1:9', uuid = () => crypto.randomUUID()
const me = uuid(), friend = uuid(), there = uuid(), stranger = uuid()

const room = (ids: string[], patch: Partial<Room> = {}): Room => ({
  code: 'ABCDEFGH', phase: 'lobby', seats: ids, hostId: ids[0]!, gameId: 'example', mapId: 'solo',
  spectators: [], sittingOut: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: uuid(), gameId: 'example', mapId: 'solo', addedById: ids[0]!, addedBy: 'Player' }],
  players: ids.map((id, n) => ({ id, name: `Player ${n + 1}`, team: null, settings: { kit: 'plain' } })),
  gameSettings: { minutes: 3 }, mapSettings: { mist: true }, ping: Object.fromEntries(ids.map(id => [id, null])),
  match: null, startedAt: null, ready: [], disconnected: [], scores: {}, teamScores: {}, result: null, note: '', ...patch
})
const listing: ServerListing = { id: '0'.repeat(32), gameId: 'example', mapId: 'solo', name: 'Server 000000', version: '1.2.3', players: 1, spectators: 0, places: 8, space: 63, password: true, accountsOnly: false }
const inside = (() => {
  const own = room([stranger, there], { autoNext: true })
  return { ...own, publicServer: { id: listing.id, places: rotationPlaces(catalog, own.queue)!, waiting: [], watchOnly: [], rotating: false } }
})()

class Route {
  static OPEN = 1
  static all: Route[] = []
  readyState = 0
  sent: { type: string; request?: number }[] = []
  visit?: VisitRequest
  onopen!: () => void
  onclose!: (event: { code: number }) => void
  onmessage!: (event: { data: string }) => void
  constructor(readonly url: URL) { Route.all.push(this) }
  open(until: 'request' | 'access' | 'session' = 'session') {
    this.readyState = 1
    this.onopen()
    if (this.url.pathname === '/visit' && this.readyState === 1) {
      this.visit = this.sent[0] as VisitRequest
      assert.equal(this.visit.type, 'visit')
      assert.equal(this.visit.operator, operator)
      if (until === 'request') return
      this.hear({ type: 'route', key: 'K'.repeat(43), challenge: 'C'.repeat(43) })
      if (until === 'access') return
      if (this.visit.party) this.hear({ type: 'waiting' })
    }
    this.hear({ type: 'session', token: 'A'.repeat(43) })
  }
  hear(event: object) { this.onmessage({ data: JSON.stringify(event) }) }
  send(text: string) { this.sent.push(JSON.parse(text)) }
  state(selfId: string, room: Room) {
    if (this.visit && room.publicServer) {
      const { name, choice } = this.visit
      room = { ...room, players: room.players.map(p => p.id === selfId ? { ...p, name } : p) }
      if (choice === 'watch') {
        room.seats = [room.hostId]
        room.spectators = [selfId]
        room.sittingOut = [selfId]
        room.publicServer = { ...room.publicServer!, watchOnly: [selfId] }
      }
    }
    this.hear({ type: 'state', selfId, room })
  }
  close() { this.readyState = 3 }
  get alive() { return this.readyState === 1 }
}
const location = Object.assign(new URL('http://127.0.0.1:4200/'), {})
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, location, WebSocket: Route, window: new EventTarget(),
  history: { replaceState(_: null, __: string, url: string) { location.hash = url.startsWith('#') ? url : '' } },
  BroadcastChannel: class { postMessage() {} }
})
const { Lobby } = await import('../../web/lobby')

async function party(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  Route.all = []
  const lobby = new Lobby(catalog, () => {}, undefined, false, operator)
  t.after(() => lobby.leave())
  lobby.remember({ name: 'Player 1' })
  lobby.create()
  await Promise.resolve()
  const [home] = Route.all
  home!.open()
  home!.state(me, room([me, friend]))
  return { lobby, home: home! }
}

test('listing a party clears the old invitation even though the owner stays connected', async t => {
  const { lobby, home } = await party(t)
  const solo = room([me])
  home.state(me, solo)
  assert.equal(location.hash, '#join=ABCDEFGH')
  home.state(me, { ...solo, autoNext: true, publicServer: inside.publicServer })
  assert.equal(lobby.state.room?.publicServer?.id, listing.id)
  assert.equal(lobby.state.inviteUrl, '')
  assert.equal(location.hash, '')
  assert(home.alive)
})

test('a different invitation arriving as the owner lists a party stays in the address bar', async t => {
  const { home } = await party(t)
  const solo = room([me])
  home.state(me, solo)
  location.hash = '#join=BCDEFGHJ'
  home.state(me, { ...solo, autoNext: true, publicServer: inside.publicServer })
  assert.equal(location.hash, '#join=BCDEFGHJ')
  location.hash = ''
})

/** The leader asked everyone to come along, and this player said yes. */
const plan = (id: string, choice: 'play' | 'watch' | 'pass' = 'play') => ({ proposal: { id, server: listing, expiresAt: 1, answers: { [me]: choice === 'pass' ? { choice } : { choice, access: 'needed' as const } } } })
const trip = (id: string, members: string[]) => ({ visiting: { id, server: listing, members } })
/** The party's own connection brings the invitation. */
const invitations = new WeakMap<object, VisitInvitation>()
function invite(lobby: InstanceType<typeof Lobby>, choice: { id: string }) {
  let offer = invitations.get(choice)
  if (!offer) {
    offer = invitation(choice.id, { server: listing, name: 'Player 2', choice: 'play' }, 'T'.repeat(43))
    invitations.set(choice, offer)
  }
  ;(lobby as unknown as { go(entry: object): void }).go({ invitation: offer })
}
async function joined(lobby: InstanceType<typeof Lobby>, home: Route, id: string) {
  home.state(me, room([friend, me], plan(id)))
  invite(lobby, { id })
  await Promise.resolve()
  const server = Route.all.at(-1)!
  server.open()
  home.state(me, room([friend, me], trip(id, [me, friend])))
  server.state(there, inside)
  return server
}
// Request numbers belong to the transport. Compare the choices visible to the party.
const told = (route: Route, from = 0) => route.sent.slice(from)
  .filter(({ type }) => type === 'answer' || type === 'back').map(({ request, ...choice }) => choice)

test('whoever watches keeps the guide beside the round, and whoever waits has it in the lobby', async t => {
  const { lobby } = await party(t), first = uuid()
  /** The news of a round without the game itself, which needs a page. */
  const round = (phase: 'loading' | 'playing', watches: boolean, id = first) => {
    const { players, ...own } = room([me, friend]), match = { ...own, id, players: players.slice(1) } as unknown as Room['match']
    const next = { ...own, players, phase, match, seats: [friend], sittingOut: [me], spectators: watches ? [me] : [] }
    Object.assign(lobby.state, lobby['turnDocuments'](lobby.state.room, next), { room: next })
  }
  const reads = () => [!!lobby.state.guide, lobby.state.documents.open]
  round('loading', true)
  lobby.openGuide('example', 'solo')
  assert.deepEqual(reads(), [true, false])
  round('playing', true)
  assert.deepEqual(reads(), [true, false], 'nobody needs the keys who only looks')
  round('loading', true, uuid())
  assert.deepEqual(reads(), [false, false], 'a later round starts without it, also for who missed the lobby between the two')
  round('playing', true)
  lobby.openGuide('example', 'solo')
  lobby.closeGuide()
  round('playing', false)
  lobby.openGuide('example', 'solo')
  assert.deepEqual(reads(), [false, true])
})

test('a guide beside a round on a server stays there when the player goes home', async t => {
  for (const calls of [false, true]) {
    const { lobby, home } = await party(t)
    // No game has to run for this.
    lobby.state.paused = 'example'
    lobby.visit(listing, 'play')
    await Promise.resolve()
    const server = Route.all[1]!
    server.open()
    const during = (own: Room): Room => ({ ...own, phase: 'loading', match: {
      id: uuid(), hostId: own.hostId, players: own.players.filter(({ id }) => own.seats.includes(id)), gameId: own.gameId!, mapId: own.mapId!, gameSettings: own.gameSettings, mapSettings: own.mapSettings
    } })
    server.state(there, inside)
    // The server knows this player by the name they came with.
    server.state(there, during({ ...inside, players: inside.players.map(player => ({ ...player, name: 'Player 1' })) }))
    lobby.openGuide('example', 'solo')
    assert.ok(lobby.state.guide, 'the panel is open')
    // Either the player goes, or a round of the party needs them.
    if (calls) home.state(me, during(room([me, friend])))
    else lobby.leave()
    assert.equal(lobby.state.room?.publicServer, undefined)
    assert.equal(lobby.state.guide, null, 'no panel comes along')
    if (!calls) home.state(me, during(room([me, friend])))
    assert.equal(lobby.state.room?.phase, 'loading')
    assert.equal(lobby.state.guide, null, 'the next round opens none by itself')
    lobby.leave()
    t.mock.timers.reset()
  }
})

test('a player visits a server while the party waits, and comes back to it as it is by then', async t => {
  const { lobby, home } = await party(t)
  const seen = () => [lobby.state.room?.players.length, !!lobby.state.room?.publicServer, lobby.state.home?.room.players.length, lobby.state.selfId, lobby.state.link]
  lobby.visit(listing, 'play')
  await Promise.resolve()
  const server = Route.all[1]!
  assert.equal(server.url.host, location.host)
  server.open()
  assert.deepEqual(seen(), [2, false, undefined, me, 'online'], 'the party stays in view until the server lets somebody in')
  server.state(there, inside)
  assert.deepEqual(seen(), [2, true, 2, there, 'online'])
  assert.equal(location.hash, '#join=ABCDEFGH', 'a reload still finds the party')

  // What happens in the party goes on behind the server, and orders go to the server.
  const third = uuid()
  home.state(me, room([me, friend, third]))
  assert.deepEqual(seen(), [2, true, 3, there, 'online'])
  const before = home.sent.length
  lobby.send({ type: 'seat', seated: false })
  assert.equal(server.sent.at(-1)!.type, 'seat')
  assert.equal(home.sent.length, before)

  lobby.leave()
  assert.equal(server.alive, false)
  assert.equal(home.alive, true)
  assert.deepEqual(seen(), [3, false, undefined, me, 'online'])
  lobby.leave()
  assert.deepEqual([home.alive, lobby.state.link, lobby.state.room], [false, 'offline', null])
})

test('a name changed on a visit reaches the private party even before it has chosen a game', async t => {
  const { lobby, home } = await party(t)
  const undecided = room([me, friend], { seats: [], queue: [], mapSettings: {}, gameSettings: {} })
  for (const player of undecided.players) player.settings = {}
  delete undecided.gameId
  delete undecided.mapId
  home.state(me, undecided)
  lobby.visit(listing, 'play')
  await Promise.resolve()
  const server = Route.all[1]!
  server.open()
  server.state(there, inside)
  assert.ok(lobby.state.home)
  assert.equal(lobby.state.home.room.gameId, undefined)
  const before = home.sent.length
  assert(lobby.rename('Noor'))
  assert.equal(server.sent.some(command => command.type === 'rename'), false)
  lobby.leave()
  home.state(me, undecided)
  assert.deepEqual(home.sent.slice(before).filter(command => command.type === 'rename'), [{ type: 'rename', name: 'Noor' }])
})

test('a server that ends or a leader who calls everyone back brings the player home', async t => {
  const { lobby, home } = await party(t)
  let id = uuid(), server = await joined(lobby, home, id)
  assert.ok(lobby.state.room?.publicServer)
  server.onclose({ code: 1008 })
  assert.match(lobby.state.problem, /lost/)
  assert.equal(lobby.state.room?.publicServer, undefined)
  assert.deepEqual(told(home), [{ type: 'back', id }])
  home.state(me, room([friend, me], trip(id, [me, friend])))
  assert.equal(told(home).length, 1, 'once is enough')

  id = uuid()
  server = await joined(lobby, home, id)
  lobby.bringBack()
  assert.deepEqual(told(home).at(-1), { type: 'back', id, all: true })
  const sent = home.sent.length
  home.state(me, room([friend, me]))
  assert.equal(server.alive, false)
  assert.equal(lobby.state.room?.publicServer, undefined)
  assert.deepEqual(told(home, sent), [], 'the party already knows')
})

test('the player goes along only for as long as the party counts on them', async t => {
  const { lobby, home } = await party(t)
  const id = uuid(), recalls = { 'called off': {}, 'answered otherwise': plan(id, 'pass'), 'another plan': plan(uuid()), 'gone without them': trip(id, [friend]) }
  for (const [why, now] of Object.entries(recalls)) {
    home.state(me, room([friend, me], plan(id)))
    invite(lobby, { id })
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open()
    assert.equal(lobby.state.going?.server.id, listing.id)
    home.state(me, room([friend, me], now))
    assert.deepEqual([server.alive, lobby.state.going], [false, null], why)
    server.state(there, inside)
    assert.equal(lobby.state.room?.publicServer, undefined, why)
  }
  // The same when they are there already.
  const server = await joined(lobby, home, id)
  home.state(me, room([friend, me], trip(id, [friend])))
  assert.deepEqual([server.alive, lobby.state.home, lobby.state.room?.players.length], [false, null, 2])
})

test('who cancels stays home, and who is refused can try again without having said no', async t => {
  const { lobby, home } = await party(t)
  const id = uuid(), begin = async () => {
    home.state(me, room([friend, me], plan(id)))
    invite(lobby, { id })
    await Promise.resolve()
    Route.all.at(-1)!.open()
    return Route.all.at(-1)!
  }
  const play = { type: 'answer', id, choice: 'play' }
  // While the leader waits for everyone that is another answer, so the player can choose again.
  await begin()
  lobby.stay()
  assert.deepEqual([told(home), lobby.state.stranded], [[{ type: 'answer', id, choice: 'pass' }], ''])
  home.state(me, room([friend, me], plan(id, 'pass')))
  lobby.answer(id, 'play')
  // Neither a refusal nor a lost connection is an answer of the player.
  ;(await begin()).onclose({ code: visitFailure.full })
  assert.deepEqual([lobby.state.problem, lobby.state.going, lobby.state.stranded, told(home).slice(1)], ['The server has too few places available.', null, id, [play]])
  assert.equal(lobby.state.room?.proposal?.answers[me]?.choice, 'play')
  lobby.answer(id, 'play')
  assert.deepEqual([lobby.state.stranded, told(home).slice(2)], ['', [play]])
  ;(await begin()).onclose({ code: 1008 })
  assert.deepEqual([lobby.state.stranded, lobby.state.going, told(home).length], [id, null, 3])
  assert.match(lobby.state.problem, /./)
  // The leader was faster and the party left.
  home.state(me, room([friend, me], trip(id, [me, friend])))
  home.state(me, room([friend, me], trip(id, [me, friend])))
  assert.deepEqual(told(home).slice(3), [{ type: 'back', id }])
  // The same after a refusal before the party says who went, and again after a lost connection.
  home.onclose({ code: 1006 })
  t.mock.timers.tick(5000)
  const again = Route.all.at(-1)!
  again.open()
  again.state(me, room([friend, me], trip(id, [me, friend])))
  again.state(me, room([friend, me], trip(id, [me, friend])))
  assert.deepEqual(told(again), [{ type: 'back', id }])
})

test('what kept a player out is no news about the next plan or after another answer', async t => {
  const { lobby, home } = await party(t), first = uuid()
  const refused = async (id: string) => {
    home.state(me, room([friend, me], plan(id)))
    lobby.answer(id, 'play')
    invite(lobby, { id })
    await Promise.resolve()
    Route.all.at(-1)!.open()
    Route.all.at(-1)!.onclose({ code: visitFailure.full })
    assert.equal(lobby.state.problem, 'The server has too few places available.')
  }
  await refused(first)
  home.state(me, room([friend, me], plan(first)))
  assert.equal(lobby.state.problem, 'The server has too few places available.', 'it stays while that plan does')
  home.state(me, room([friend, me], plan(uuid())))
  assert.deepEqual([lobby.state.problem, lobby.state.stranded], ['', ''])
  const second = uuid()
  await refused(second)
  lobby.answer(second, 'pass')
  assert.deepEqual([lobby.state.problem, lobby.state.stranded], ['', ''])
  const third = uuid()
  await refused(third)
  home.hear({ type: 'error', code: 'other', message: 'Something else.' })
  home.state(me, room([friend, me]))
  assert.deepEqual([lobby.state.problem, lobby.state.stranded], ['Something else.', ''], 'other news stays')
})

test('a place on the server counts only while this player is on the way there', async t => {
  const { lobby, home } = await party(t), id = uuid(), access = () => {
    const own = lobby.state.room?.proposal?.answers[me]
    return own && 'access' in own ? own.access : own?.choice
  }
  const approved = () => home.state(me, room([friend, me], { proposal: { ...plan(id).proposal, answers: { [me]: { choice: 'play', access: 'approved' } } } }))
  home.state(me, room([friend, me], plan(id)))
  lobby.answer(id, 'play')
  invite(lobby, { id })
  await Promise.resolve()
  Route.all.at(-1)!.open()
  approved()
  assert.equal(access(), 'approved')
  Route.all.at(-1)!.onclose({ code: 1008 })
  assert.equal(access(), 'needed', 'the party has not heard yet that it failed')
  approved()
  assert.equal(access(), 'needed')
  lobby.answer(id, 'play')
  assert.equal(access(), 'needed', 'the same answer starts a new way there')
  invite(lobby, { id })
  await Promise.resolve()
  approved()
  assert.equal(access(), 'approved')
})

test('an invitation counts once, and another answer replaces it', async t => {
  const { lobby, home } = await party(t)
  const first = { id: uuid() }
  home.state(me, room([friend, me], plan(first.id)))
  invite(lobby, { id: uuid() })
  assert.equal(Route.all.length, 1, 'nobody asked for that one')
  invite(lobby, first)
  await Promise.resolve()
  invite(lobby, first)
  await Promise.resolve()
  assert.equal(Route.all.length, 2)
  const old = Route.all[1]!
  old.open()
  invite(lobby, { ...first })
  await Promise.resolve()
  const now = Route.all[2]!
  assert.deepEqual([old.alive, Route.all.length], [false, 3])
  now.open()
  // What the old one still says is over.
  old.hear({ type: 'error', code: 'other', message: 'Too late.' })
  old.state(there, inside)
  assert.deepEqual([lobby.state.problem, lobby.state.going?.server.id, lobby.state.room?.players.length], ['', listing.id, 2])
  home.state(me, room([friend, me], trip(first.id, [me, friend])))
  now.state(there, inside)
  assert.ok(lobby.state.room?.publicServer)
  invite(lobby, { ...first })
  assert.equal(Route.all.length, 3, 'on a server no invitation counts')
})

test('a party and a server never take the place of the one the player chose last', async t => {
  const { lobby, home } = await party(t), seen = () => lobby.state.room
  lobby.leave()
  assert.equal(home.alive, false)
  // A server, then a party.
  lobby.visit(listing, 'play')
  await Promise.resolve()
  const server = Route.all.at(-1)!
  server.open()
  lobby.create()
  await Promise.resolve()
  assert.deepEqual([server.alive, lobby.state.going], [false, null])
  server.state(there, inside)
  assert.equal(seen(), null)
  // A party, then a server.
  const late = Route.all.at(-1)!
  late.open()
  lobby.visit(listing, 'play')
  await Promise.resolve()
  assert.deepEqual([late.alive, lobby.state.link], [false, 'offline'])
  late.state(me, room([me]))
  assert.equal(seen(), null)
  const second = Route.all.at(-1)!
  second.open()
  second.state(there, inside)
  assert.ok(seen()?.publicServer)
  assert.equal(lobby.state.home, null)
})

test('another invitation in the address ends the visit and the party behind it', async t => {
  const { lobby, home } = await party(t)
  const server = await joined(lobby, home, uuid())
  const go = (hash: string) => { location.hash = hash; window.dispatchEvent(new Event('hashchange')) }
  go('#join=ABCDEFGH')
  assert.deepEqual([server.alive, home.alive], [true, true], 'that is the party that waits')
  // Also when the server speaks before the browser says that the address changed.
  location.hash = '#join=HGFEDCBA'
  server.state(there, inside)
  go('#join=HGFEDCBA')
  assert.deepEqual([server.alive, home.alive, lobby.state.room, lobby.state.home, lobby.state.invited, location.hash], [false, false, null, null, 'HGFEDCBA', '#join=HGFEDCBA'])
})

test('a player who came alone stays on the server when the party ends, and can change their mind before they are in', async t => {
  const { lobby, home } = await party(t)
  lobby.visit(listing, 'play')
  await Promise.resolve()
  lobby.stay()
  assert.equal(lobby.state.going, null)
  assert.equal(lobby.state.room?.players.length, 2)
  lobby.visit(listing, 'play')
  await Promise.resolve()
  Route.all.at(-1)!.open()
  Route.all.at(-1)!.onclose({ code: visitFailure.full })
  assert.deepEqual([lobby.state.problem, lobby.state.going, lobby.state.room?.players.length], ['The server has too few places available.', null, 2])
  lobby.visit(listing, 'watch')
  await Promise.resolve()
  const server = Route.all.at(-1)!
  server.open()
  server.state(there, inside)
  home.hear({ type: 'error', code: 'removed', message: 'You were removed from the party.' })
  assert.deepEqual([lobby.state.home, lobby.state.problem], [null, 'You were removed from the party. You are still on this server.'])
  assert.ok(lobby.state.room?.publicServer)
  lobby.leave()
  assert.equal(lobby.state.room, null)
})

test('a plan for the whole party ends the way to a server alone', async t => {
  const { lobby, home } = await party(t), begin = async () => {
    lobby.visit(listing, 'play')
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open()
    return server
  }
  const stays = (server: Route, why: string) => {
    server.state(there, inside)
    assert.deepEqual([server.alive, lobby.state.going, lobby.state.home, lobby.state.room?.publicServer], [false, null, null, undefined], why)
  }
  const first = await begin()
  lobby.propose(listing)
  assert.equal(home.sent.at(-1)!.type, 'propose')
  stays(first, 'asking the party')
  const id = uuid()
  home.state(me, room([me, friend], { proposal: { ...plan(id).proposal, answers: {} } }))
  lobby.answer(id, 'pass')
  stays(first, 'after an answer too')
  home.state(me, room([me, friend]))
  const second = await begin()
  home.state(me, room([me, friend], { proposal: { ...plan(uuid()).proposal, answers: {} } }))
  stays(second, 'a plan that somebody else began')
})

test('a refusal can be the first report about a new answer, without a separate invitation', async t => {
  const { lobby, home } = await party(t), id = uuid()
  const where = { id, server: listing, expiresAt: 1 }
  home.state(me, room([friend, me], { proposal: { ...where, answers: {} } }))
  const refused = (choice: 'play' | 'watch') => home.state(me, room([friend, me], {
    proposal: { ...where, answers: { [me]: { choice, access: 'refused' } } }
  }))
  for (const choice of ['play', 'watch'] as const) {
    lobby.answer(id, choice)
    refused(choice)
    refused(choice)
    t.mock.timers.tick(5000)
    assert.deepEqual([lobby.state.stranded, lobby.state.problem, lobby.state.going],
      [id, 'The server did not let you in.', null], choice)

    // Repeating the same choice must not turn a copy of the old refusal into another failure.
    lobby.answer(id, choice)
    refused(choice)
    t.mock.timers.tick(5000)
    assert.deepEqual([lobby.state.stranded, lobby.state.problem], ['', ''])
  }
})

test('a refusal that only the party knows lets the player try again, and ends nothing that still goes on', async t => {
  const { lobby, home } = await party(t), id = uuid()
  const says = (access: 'needed' | 'refused', choice: 'play' | 'watch' = 'play', plan = id) => home.state(me, room([friend, me], { proposal: { id: plan, server: listing, expiresAt: 1, answers: { [me]: { choice, access } } } }))
  const begin = async (until: 'access' | 'session' = 'session') => {
    invite(lobby, { id })
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open(until)
    return server
  }
  const seen = () => [lobby.state.stranded, lobby.state.problem, !!lobby.state.going]
  const unsaid = 'The server did not let you in.', answers = told(home).length
  says('needed')
  lobby.answer(id, 'play')
  const first = await begin()
  lobby.show('games')
  says('refused')
  assert.deepEqual(seen(), ['', '', true], 'the server can still say why')
  // News about something else does not put it off.
  t.mock.timers.tick(1500)
  says('refused')
  t.mock.timers.tick(600)
  assert.deepEqual([...seen(), first.alive, lobby.state.room?.proposal?.answers[me]?.choice], [id, unsaid, false, false, 'play'])

  // The same answer again. What the party said about the last one does not count against it.
  lobby.answer(id, 'play')
  says('refused')
  t.mock.timers.tick(3000)
  assert.deepEqual(seen(), ['', '', false])
  says('needed')
  const second = await begin()
  says('refused')
  second.onclose({ code: visitFailure.full })
  assert.deepEqual(seen(), [id, 'The server has too few places available.', false])
  t.mock.timers.tick(3000)
  says('refused')
  assert.deepEqual(seen(), [id, 'The server has too few places available.', false], 'the reason stays')

  // A wrong password is a refusal as well, while the operator asks again.
  lobby.answer(id, 'play')
  says('needed')
  const third = await begin('access')
  assert.ok(lobby.state.going?.access)
  says('refused')
  t.mock.timers.tick(3000)
  assert.deepEqual([seen(), third.alive], [['', '', true], true])
  third.hear({ type: 'waiting' })

  // Another answer, and another plan, have nothing to do with it.
  says('refused')
  lobby.answer(id, 'watch')
  says('refused')
  t.mock.timers.tick(3000)
  assert.deepEqual(seen(), ['', '', false])
  says('needed', 'watch')
  says('refused', 'watch')
  assert.deepEqual(seen(), [id, unsaid, false], 'without a way there is nothing to wait for')
  says('needed', 'play', uuid())
  assert.deepEqual(seen(), ['', '', false])
  assert.equal(told(home).length, answers + 4, 'the party hears each answer once')
})

test('a same-choice retry survives a previous refusal in flight and a skipped access update', async t => {
  const { lobby, home } = await party(t), id = uuid()
  const where = { id, server: listing, expiresAt: 1 }
  const report = (access: 'needed' | 'refused' | 'approved') => home.state(me, room([friend, me], {
    proposal: { ...where, answers: { [me]: { choice: 'play', access } } }
  }))
  const start = async (request: number) => {
    assert.equal(home.sent.at(-1)!.request, request)
    home.hear({ type: 'visit', id, request, ticket: 'T'.repeat(43) })
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open('access')
    return server
  }
  home.state(me, room([friend, me], { proposal: { ...where, answers: {} } }))
  lobby.answer(id, 'play')
  const first = await start(1)
  report('needed')
  report('refused')
  lobby.answer(id, 'play')
  assert(!first.alive)
  report('refused') // Sent before the party received request 2.
  t.mock.timers.tick(3000)
  assert.equal(lobby.state.stranded, '')
  const second = await start(2)
  // The host can combine "needed" and "refused" into a single state for a large party.
  report('refused')
  t.mock.timers.tick(3000)
  assert(second.alive && lobby.state.going?.access)
  assert.equal(lobby.state.stranded, '')
  second.hear({ type: 'waiting' })
  report('approved')
  t.mock.timers.tick(3000)
  assert(second.alive && !lobby.state.going?.access)
  assert.equal(lobby.state.room?.proposal?.answers[me].access, 'approved')
  home.state(me, room([friend, me], trip(id, [me])))
  second.hear({ type: 'session', token: 'A'.repeat(43) })
  second.state(there, inside)
  assert(lobby.state.room?.publicServer)
  assert.equal(lobby.state.home?.room.visiting?.id, id)
})

for (const again of [false, true]) {
  test('leaving during a password retry cannot ' + (again ? 'close a later solo visit' : 'bring the refusal back'), async t => {
    const { lobby, home } = await party(t), id = uuid()
    const where = { id, server: listing, expiresAt: 1 }
    home.state(me, room([friend, me], { proposal: { ...where, answers: {} } }))
    lobby.answer(id, 'play')
    home.hear({ type: 'visit', id, request: home.sent.at(-1)!.request, ticket: 'T'.repeat(43) })
    await Promise.resolve()
    const first = Route.all.at(-1)!
    first.open('access')
    assert.ok(lobby.state.going?.access)
    home.state(me, room([friend, me], { proposal: { ...where, answers: { [me]: { choice: 'play', access: 'refused' } } } }))
    // Closing this socket clears the access URL synchronously, before leave returns.
    lobby.leave()
    assert.equal(first.alive, false)
    if (again) {
      lobby.visit(listing, 'play')
      await Promise.resolve()
      Route.all.at(-1)!.open('request')
    }
    t.mock.timers.tick(5000)
    assert.deepEqual([lobby.state.stranded, lobby.state.problem, !!lobby.state.going, Route.all.at(-1)!.alive], ['', '', again, again])
    if (again) {
      Route.all.at(-1)!.hear({ type: 'route', key: 'K'.repeat(43), challenge: 'D'.repeat(43) })
      assert.equal(lobby.state.going?.access, operator + '/access#' + 'D'.repeat(43))
    }
  })
}

test('who came alone is back at the list when the server ends, without an invitation to try again', async t => {
  const go = async (lobby: InstanceType<typeof Lobby>) => {
    lobby.visit(listing, 'play')
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open()
    server.state(there, inside)
    return server
  }
  const ends: [string, (server: Route) => void][] = [['lost', server => server.onclose({ code: 1008 })], ['removed', server => server.hear({ type: 'error', code: 'removed', message: 'The host removed you from the room.' })]]
  for (const [why, end] of ends) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    Route.all = []
    const lobby = new Lobby(catalog, () => {}, undefined, false, operator)
    lobby.remember({ name: 'Player 1' })
    const server = await go(lobby)
    end(server)
    assert.deepEqual([lobby.state.page, lobby.state.room, lobby.state.invited, location.hash, lobby.state.link, lobby.state.servers?.gameId], ['servers', null, '', '', 'offline', 'example'], why)
    assert.match(lobby.state.problem, /./)
    t.mock.timers.reset()
  }
  // A party that waits behind it is where the player goes back to.
  const { lobby, home } = await party(t), server = await go(lobby)
  server.onclose({ code: 1008 })
  assert.deepEqual([lobby.state.page, lobby.state.room?.code, home.alive, location.hash], ['party', 'ABCDEFGH', true, '#join=ABCDEFGH'])
  // Leaving is no trouble, and the owner of a server has no list to return to.
  lobby.leave()
  assert.equal(lobby.state.page, 'games')
})

test('losing the party costs nobody their place on the server', async t => {
  for (const lose of [(home: Route) => home.hear({ type: 'error', code: 'removed', message: 'You were removed from the party.' }), (home: Route) => home.onclose({ code: 1008 })]) {
    const { lobby, home } = await party(t)
    const server = await joined(lobby, home, uuid())
    lose(home)
    assert.ok(lobby.state.room?.publicServer)
    assert.equal(lobby.state.home, null)
    assert.match(lobby.state.problem, / You are still on this server\.$/)
    assert.equal(location.hash, '', 'a reload does not look for a party that is over')
    server.onclose({ code: 1008 })
    assert.deepEqual([lobby.state.room, lobby.state.link], [null, 'offline'])
    t.mock.timers.reset()
  }
})

test('the party hears every answer, also one that takes back what it has not confirmed yet', async t => {
  const { lobby, home } = await party(t), id = uuid(), own = () => lobby.state.room?.proposal?.answers[me]?.choice
  home.state(me, room([friend, me], plan(id)))
  lobby.answer(id, 'watch')
  lobby.answer(id, 'play')
  const choices = (['watch', 'play'] as const).map(choice => ({ type: 'answer', id, choice }))
  assert.deepEqual([told(home), own()], [choices, 'play'])
  // The party gets to the first one only now.
  home.state(me, room([friend, me], plan(id, 'watch')))
  invite(lobby, { id })
  await Promise.resolve()
  const way = Route.all.at(-1)!
  way.open()
  home.state(me, room([friend, me], plan(id)))
  assert.deepEqual([told(home), own(), way.alive], [choices, 'play', true])
  way.state(there, inside)
  assert.ok(lobby.state.room?.publicServer)
})

test('an answer whose invitation got lost is given again', async t => {
  const { lobby, home } = await party(t), id = uuid()
  home.state(me, room([friend, me], plan(id, 'pass')))
  lobby.answer(id, 'play')
  home.state(me, room([friend, me], plan(id)))
  const back = (from: Route) => {
    from.onclose({ code: 1006 })
    t.mock.timers.tick(5000)
    const next = Route.all.at(-1)!
    next.open()
    next.state(me, room([friend, me], plan(id)))
    return next
  }
  const again = back(home)
  assert.deepEqual(told(again), [{ type: 'answer', id, choice: 'play' }])
  // With the invitation in hand there is nothing to ask for.
  invite(lobby, { id })
  await Promise.resolve()
  const way = Route.all.at(-1)!
  way.open()
  assert.deepEqual([told(back(again)), way.alive], [[], true])
})

test('a choice stays in view through a lost connection and a word about something else', async t => {
  const { lobby, home } = await party(t), id = uuid(), own = () => lobby.state.room?.proposal?.answers[me]?.choice
  home.state(me, room([friend, me], plan(id)))
  lobby.answer(id, 'pass')
  home.hear({ type: 'error', code: 'other', message: 'Choose a map first.' })
  assert.deepEqual([own(), lobby.state.problem], ['pass', 'Choose a map first.'])
  home.onclose({ code: 1006 })
  assert.deepEqual([own(), lobby.state.link], ['pass', 'reconnecting'])
})

test('an old refusal says nothing about a newer answer', async t => {
  const { lobby, home } = await party(t)
  const id = uuid()
  home.state(me, room([friend, me], plan(id)))
  invite(lobby, { id })
  await Promise.resolve()
  const old = Route.all.at(-1)!
  old.open()
  lobby.answer(id, 'watch')
  assert.deepEqual([old.alive, lobby.state.going], [false, null])
  old.hear({ type: 'error', code: 'other', message: 'This invitation is over.' })
  assert.deepEqual(told(home), [{ type: 'answer', id, choice: 'watch' }])
  assert.equal(lobby.state.problem, '')
})

test('the party hears of a cancellation that fell in a lost connection', async t => {
  const { lobby, home } = await party(t)
  const id = uuid()
  home.state(me, room([friend, me], plan(id)))
  invite(lobby, { id })
  await Promise.resolve()
  Route.all.at(-1)!.open()
  home.onclose({ code: 1006 })
  lobby.stay()
  t.mock.timers.tick(5000)
  const again = Route.all.at(-1)!
  again.open()
  again.state(me, room([friend, me], plan(id)))
  again.state(me, room([friend, me], plan(id)))
  assert.deepEqual(told(again), [{ type: 'answer', id, choice: 'pass' }])
  // The player can still change their mind.
  again.state(me, room([friend, me], plan(id, 'pass')))
  lobby.answer(id, 'play')
  again.state(me, room([friend, me], plan(id)))
  assert.deepEqual(told(again).slice(1), [{ type: 'answer', id, choice: 'play' }])
})

test('an answer given while the party is out of reach is what it hears', async t => {
  for (const choice of ['pass', 'watch'] as const) {
    const { lobby, home } = await party(t), id = uuid(), own = () => lobby.state.room?.proposal?.answers[me]?.choice
    home.state(me, room([friend, me], plan(id)))
    invite(lobby, { id })
    await Promise.resolve()
    const way = Route.all.at(-1)!
    way.open()
    home.onclose({ code: 1006 })
    lobby.answer(id, choice)
    assert.deepEqual([way.alive, lobby.state.going, own()], [false, null, choice])
    // The server had them in a moment before. That is over.
    way.state(there, inside)
    assert.equal(lobby.state.room?.publicServer, undefined)
    t.mock.timers.tick(5000)
    const again = Route.all.at(-1)!
    again.open()
    again.state(me, room([friend, me], plan(id)))
    again.state(me, room([friend, me], plan(id)))
    assert.deepEqual([told(again), own()], [[{ type: 'answer', id, choice }], choice])
    again.state(me, room([friend, me], plan(id, choice)))
    assert.deepEqual([told(again).length, own()], [1, choice])
    lobby.leave()
    t.mock.timers.reset()
  }
})

test('a place in the party is free after a lost connection too', async t => {
  const { lobby, home } = await party(t), seats = (route: Route) => (route.sent as { type: string; seated?: boolean }[]).filter(({ type }) => type === 'seat').map(({ seated }) => seated)
  home.state(me, room([friend, me]))
  lobby.visit(listing, 'play')
  await Promise.resolve()
  const server = Route.all.at(-1)!
  server.open()
  server.state(there, inside)
  home.state(me, room([friend, me]))
  assert.deepEqual(seats(home), [false], 'once for each connection')
  const back = (now: Room) => {
    Route.all.filter(route => route !== server).at(-1)!.onclose({ code: 1006 })
    t.mock.timers.tick(5000)
    const route = Route.all.at(-1)!
    route.open()
    route.state(me, now)
    return route
  }
  assert.deepEqual(seats(back(room([friend, me]))), [false])
  assert.deepEqual(seats(back(room([friend, me], { seats: [friend], sittingOut: [me] }))), [])
  const last = back(room([friend, me]))
  assert.deepEqual(seats(last), [], 'a place they got back since then stays theirs')
  lobby.leave()
  assert.deepEqual([server.alive, seats(last)], [false, [true]])
})

test('an invitation that the browser has not told about yet outlives a visit that begins or ends', async t => {
  const other = '#join=BCDEFGHJ', open = () => {
    location.hash = other
    return () => (globalThis.window as EventTarget).dispatchEvent(new Event('hashchange'))
  }
  // It arrives with the first word of a server that the player chose without a party.
  Route.all = []
  const alone = new Lobby(catalog, () => {}, undefined, false, operator)
  alone.remember({ name: 'Player 1' })
  alone.visit(listing, 'play')
  await Promise.resolve()
  const server = Route.all.at(-1)!
  server.open()
  const first = open()
  server.state(there, inside)
  assert.equal(location.hash, other)
  first()
  assert.deepEqual([alone.state.invited, server.alive, alone.state.room], ['BCDEFGHJ', false, null])
  alone.leave()
  // It arrives while the leader brings everybody back.
  const { lobby, home } = await party(t), id = uuid(), visited = await joined(lobby, home, id)
  const second = open()
  home.state(me, room([friend, me]))
  assert.deepEqual([visited.alive, lobby.state.room?.code, location.hash], [false, 'ABCDEFGH', other])
  second()
  assert.deepEqual([lobby.state.invited, home.alive, lobby.state.room], ['BCDEFGHJ', false, null])
})

test('an invitation that comes again starts nothing', async t => {
  const { lobby, home } = await party(t)
  const first = { id: uuid() }, second = { ...first }
  home.state(me, room([friend, me], plan(first.id)))
  invite(lobby, first)
  await Promise.resolve()
  lobby.stay()
  home.state(me, room([friend, me], plan(first.id, 'pass')))
  invite(lobby, first)
  await Promise.resolve()
  invite(lobby, { ...first })
  await Promise.resolve()
  assert.equal(Route.all.length, 2, 'not after the player cancelled')
  lobby.answer(first.id, 'watch')
  home.state(me, room([friend, me], plan(first.id, 'watch')))
  invite(lobby, second)
  await Promise.resolve()
  invite(lobby, first)
  await Promise.resolve()
  assert.deepEqual([Route.all.length, Route.all[2]!.readyState], [3, 0], 'and not in the place of a newer one')
})

test('a spectator who returns stays without a place, also after the round ends', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  Route.all = []
  const lobby = new Lobby(catalog, () => {})
  // The view itself needs a page.
  t.mock.method(lobby as unknown as { follow(): void }, 'follow', () => {})
  t.after(() => lobby.leave())
  lobby.remember({ name: 'Player 1' })
  await lobby.join('ABCDEFGH', true)
  await Promise.resolve()
  const watching = { seats: [friend], sittingOut: [me], spectators: [me] }, { players, gameId, mapId, gameSettings, mapSettings, queue } = room([friend, me])
  const round = { ...watching, queue, phase: 'playing' as const, startedAt: 0, ready: [friend], match: { id: uuid(), hostId: friend, players: players.slice(0, 1), gameId: gameId!, mapId: mapId!, gameSettings, mapSettings } }
  const seen = () => [lobby.state.link, lobby.state.room?.phase, lobby.state.room?.seats, lobby.state.room?.spectators]
  const first = Route.all[0]!
  first.open()
  first.state(me, room([friend, me], round))
  assert.deepEqual(seen(), ['online', 'playing', [friend], [me]])
  first.onclose({ code: 1006 })
  assert.equal(lobby.state.link, 'reconnecting')
  t.mock.timers.tick(5000)
  const again = Route.all.at(-1)!
  assert.notEqual(again, first)
  again.open()
  again.state(me, room([friend, me], round))
  assert.deepEqual(seen(), ['online', 'playing', [friend], [me]])
  // The round is over and a place is free. Only the player can ask for it.
  again.state(me, room([friend, me], { ...watching, queue }))
  again.state(me, room([friend, me], { ...watching, queue }))
  assert.deepEqual(seen(), ['online', 'lobby', [friend], [me]])
  assert.deepEqual([...first.sent, ...again.sent].filter(({ type }) => type === 'seat'), [])
})

test('a friend who visits a server alone never holds up a round of the party', async t => {
  const { lobby, home } = await party(t), seats = () => (home.sent as { type: string; expected?: string }[]).filter(({ type }) => type === 'seat').map(({ expected, ...command }) => command)
  // Launch ends a visit that has not begun.
  lobby.visit(listing, 'play')
  await Promise.resolve()
  const late = Route.all.at(-1)!
  late.open()
  lobby.launch('')
  assert.deepEqual([late.alive, lobby.state.going], [false, null])
  // Their place is free while they are away, and comes back with them.
  const go = async () => {
    lobby.visit(listing, 'play')
    await Promise.resolve()
    const server = Route.all.at(-1)!
    server.open()
    server.state(there, inside)
    return server
  }
  await go()
  assert.deepEqual(seats(), [{ type: 'seat', seated: false }])
  home.state(me, room([me, friend], { seats: [friend], sittingOut: [me] }))
  lobby.leave()
  assert.deepEqual(seats().slice(1), [{ type: 'seat', seated: true, wait: true }])
  home.state(me, room([me, friend], { seats: [friend, me] }))
  home.state(me, room([me, friend], { seats: [friend], sittingOut: [me] }))
  assert.equal(seats().length, 2, 'sitting out later is their own choice')
  // A round that counts on them brings them back.
  home.state(me, room([me, friend]))
  const server = await go(), now = room([friend, me])
  lobby.state.paused = 'example'
  home.state(me, { ...now, phase: 'loading', match: {
    id: uuid(), hostId: friend, gameId: 'example', mapId: 'solo', gameSettings: now.gameSettings, mapSettings: now.mapSettings,
    players: now.players.map(({ id, name, team, settings }) => ({ id, name, team, settings }))
  } as Room['match'] })
  assert.deepEqual([server.alive, lobby.state.room?.phase, lobby.state.home], [false, 'loading', null])
  // Nothing of it follows them to another party.
  lobby.leave()
  lobby.create()
  await Promise.resolve()
  const other = Route.all.at(-1)!
  other.open()
  other.state(me, room([me, friend], { seats: [friend], sittingOut: [me] }))
  assert.deepEqual(other.sent.map(({ type }) => type).filter(type => type === 'seat'), [])
})

test('a party that plans a visit, is on one or counts down is never two of these at once', async t => {
  const id = uuid(), both = { ...plan(id), ...trip(id, [me]) }
  for (const patch of [both, { ...plan(id), advanceAt: 1, autoNext: true }, { ...trip(id, [me]), advanceAt: 1, autoNext: true }, { ...inside, ...plan(id) }, { ...inside, ...trip(id, [stranger]) }]) {
    const { lobby, home } = await party(t)
    home.state(me, room([friend, me], plan(id)))
    assert.ok(lobby.state.room?.proposal)
    home.state('publicServer' in patch ? there : me, { ...room([friend, me]), ...patch })
    assert.match(lobby.state.problem, /invalid message/)
    t.mock.timers.reset()
  }
})
