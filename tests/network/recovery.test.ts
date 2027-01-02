import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import type { Duplex } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { WebSocket as Wire } from 'ws'
import type { Room } from '../../shared/protocol.ts'
import { connectRoom } from '../../web/network.ts'
import { catalog, lobby, play, service, state, type Client } from '../rooms/support.ts'
import { bundleHost } from './bundle.ts'

test('a late viewer follows the bundled host through a broken connection and the result', async t => {
  const { attach, authority, cleanup } = await bundleHost()
  t.after(cleanup)
  const { clients, leader, server, url, code } = await lobby(t, 1, authority, attach)
  const matchId = await play(clients)
  const routes: Duplex[] = []
  server.on('upgrade', (_req, socket) => routes.push(socket))
  const events = new EventEmitter()
  const signal = AbortSignal.timeout(6000)
  const next = (key: string) => once(events, key, { signal })
  let opens = 0, id = ''
  const first = next('view')
  const viewer = connectRoom(catalog, {
    onOpen() { if (!opens++) viewer.send({ type: 'join', name: 'Viewer', code, spectator: true }) },
    onEvent(event) {
      if (event.type === 'error') assert.fail(event.message)
      if (event.type === 'data') {
        assert.deepEqual(event.payload, Uint8Array.of(42))
        events.emit('view', opens)
      } else if (event.type === 'state' && !id) {
        id = event.selfId
        assert.deepEqual(event.room.spectators, [id])
        assert.equal(event.room.match?.id, matchId)
        viewer.send({ type: 'watching', matchId, active: true })
      } else if (event.type === 'state' && event.room.result) events.emit('finish', event.room.result.winner)
    },
    onClose(reason) { assert.fail(reason) }
  }, url)
  try {
    assert.deepEqual(await first, [1])
    routes[0].destroy()
    while (opens < 2) await next('view')
    assert.deepEqual(await next('view'), [2])
    viewer.send({ type: 'data', matchId, payload: Uint8Array.of(1) })
    const finished = next('finish')
    for (let i = 0; i < 3; i++) leader.data(matchId, 1)
    assert.deepEqual(await finished, [leader.id])
  } finally {
    // Close the extra client before the shared fixture waits for server.close().
    viewer.close()
    for (const route of routes) route.destroy()
  }
})

/** One raw host and the browser connection implementation on a loopback WebSocket. */
async function pair(t: TestContext, holdFirstResume = false) {
  const { leader, server, url, code, games } = await lobby(t, 1)
  leader.send({ type: 'select', gameId: 'example', mapId: 'duel' })
  await leader.state('lobby')
  const routes: Duplex[] = []
  server.on('upgrade', (_req, socket) => {
    routes.push(socket)
    // The upgrade response has gone out. Withhold the first replacement
    // session and state while the host receives the resume normally.
    if (holdFirstResume && routes.length === 2) socket.cork()
  })
  const observed = new EventEmitter()
  let opens = 0, drops = 0, id = ''
  const errors: string[] = []
  const guest = connectRoom(catalog, {
    onOpen() { if (!opens++) guest.send({ type: 'join', name: 'Guest', code }) },
    onEvent(event) {
      if (event.type === 'error') errors.push(event.code)
      if (event.type !== 'state') return
      id ||= event.selfId
      assert.equal(event.selfId, id)
      const { phase, ready, match } = event.room
      if (phase === 'loading' && !ready.includes(id)) guest.send({ type: 'ready', matchId: match!.id })
      if (phase === 'playing') observed.emit('playing', event.room)
    },
    onReconnecting() { drops++ },
    onClose(reason) { errors.push(reason) }
  }, url)
  function close() {
    guest.close()
    for (const route of routes) route.destroy()
  }
  t.after(close)
  const playing = async (): Promise<Room> =>
    (await once(observed, 'playing', { signal: AbortSignal.timeout(6000) }))[0]
  assert.equal((await leader.state('lobby')).players.length, 2)
  const started = playing()
  leader.send({ type: 'launch' })
  const matchId = (await leader.state('loading')).match!.id
  leader.send({ type: 'ready', matchId })
  await leader.state('loading')
  await leader.state('loading')
  await leader.state('playing')
  assert.equal((await started).match?.id, matchId)
  return { leader, guest, id, routes, games, matchId, playing, close, errors, counts: () => ({ opens, drops }) }
}

test('a session received just before a lost first state resumes without joining twice', async t => {
  const { leader, url, code } = await lobby(t, 1)
  let first = true
  const send = Wire.prototype.send
  t.mock.method(Wire.prototype, 'send', function (this: Wire, data: unknown, ...args: unknown[]) {
    if (first && typeof data === 'string') {
      const notice = JSON.parse(data)
      if (notice.type === 'state' && notice.selfId !== leader.id) {
        first = false
        this.close(1011)
        return
      }
    }
    return Reflect.apply(send, this, [data, ...args])
  })
  const seen = new EventEmitter()
  let joins = 0, drops = 0, id = ''
  const errors: string[] = []
  const guest = connectRoom(catalog, {
    onOpen() {
      if (!id) {
        joins++
        guest.send({ type: 'join', name: 'Interrupted', code })
      }
    },
    onReconnecting() { drops++ },
    onEvent(event) {
      if (event.type === 'error') errors.push(event.code)
      if (event.type === 'state') {
        id = event.selfId
        seen.emit('state')
      }
    },
    onClose(message) { errors.push(message) }
  }, url)
  try {
    await once(seen, 'state', { signal: AbortSignal.timeout(5000) })
    assert.equal((await leader.state('lobby')).players[1].id, id)
    assert.deepEqual((await leader.state('lobby')).disconnected, [id])
    assert.deepEqual((await leader.state('lobby')).disconnected, [])
    assert.equal(drops, 1)
    assert.equal(joins, 1)
    assert.deepEqual(errors, [])
  } finally { guest.close() }
})

test('a game sending on every 240 Hz frame is paced on the client without losing the seat', async t => {
  const { leader, guest, matchId, errors, close } = await pair(t)
  try {
    const sent = t.mock.method(WebSocket.prototype, 'send')
    let now = performance.now()
    t.mock.method(performance, 'now', () => now)
    for (let frame = 0; frame < 6 * 240; frame++) {
      now += 1000 / 240
      guest.send({ type: 'data', matchId, payload: Uint8Array.of(frame) })
    }
    const count = sent.mock.calls.filter(call => call.arguments[0] instanceof Uint8Array).length
    assert(count >= 562 && count <= 570, String(count))
    guest.send({ type: 'leave' })
    assert.equal((await leader.state('lobby')).players.length, 1)
    assert.deepEqual(errors, [])
  } finally { close() }
})

test('a 60 Hz game can send the twelve inputs accumulated during a 200 ms hitch', async t => {
  const { leader, guest, games, matchId, errors, close } = await pair(t)
  try {
    for (let frame = 0; frame < 12; frame++) {
      guest.send({ type: 'data', matchId, payload: Uint8Array.of(frame) })
    }
    guest.send({ type: 'leave' })
    await leader.state('lobby')
    assert.deepEqual(games[0].inputs.map(i => i.payload[0]), Array.from({ length: 12 }, (_, i) => i))
    assert.deepEqual(errors, [])
  } finally { close() }
})

test('a reconnect preserves the latest byte count within the same visible percent', async t => {
  const { leader, url, code, server } = await lobby(t, 1)
  const routes: Duplex[] = []
  server.on('upgrade', (_req, socket) => { routes.push(socket) })
  const events = new EventEmitter()
  let id = '', matchId = ''
  const guest = connectRoom(catalog, {
    onOpen() {
      if (!id) guest.send({ type: 'join', name: 'Guest', code })
      else events.emit('resumed')
    },
    onEvent(event) {
      if (event.type === 'error') assert.fail(event.message)
      if (event.type !== 'state') return
      id = event.selfId
      if (event.room.match && !matchId) {
        matchId = event.room.match.id
        guest.send({ type: 'progress', matchId, percent: 0, received: 1 })
      }
    },
    onReconnecting() {
      for (const received of [2, 4, 3]) guest.send({ type: 'progress', matchId, percent: 0, received })
    },
    onClose(reason) { assert.fail(reason) }
  }, url)
  try {
    await leader.state('lobby')
    leader.send({ type: 'launch' })
    await leader.state('loading')
    const first = await leader.state('loading')
    const report = { [id]: { step: 'download', percent: 0 } }
    assert.deepEqual(first.loading, report)
    const sent = t.mock.method(WebSocket.prototype, 'send')
    const resumed = once(events, 'resumed', { signal: AbortSignal.timeout(6000) })
    routes[0].destroy()
    assert.deepEqual((await leader.state('loading')).disconnected, [id])
    assert.deepEqual((await leader.state('loading')).loading, report)
    await resumed
    const commands = sent.mock.calls.map(call => JSON.parse(String(call.arguments[0])))
    assert.deepEqual(commands.filter(c => c.matchId), [{ type: 'progress', matchId, percent: 0, received: 4 }])
  } finally {
    guest.close()
    for (const route of routes) route.destroy()
  }
})

test('a reconnect sends just the latest loading milestone and never displaces ready', async t => {
  const { leader, url, code, server } = await lobby(t, 1)
  const routes: Duplex[] = []
  server.on('upgrade', (_req, socket) => { routes.push(socket) })
  const seen = new EventEmitter()
  let id = '', matchId = '', drops = 0
  const errors: string[] = []
  const guest = connectRoom(catalog, {
    onOpen() { if (!id) guest.send({ type: 'join', name: 'Guest', code }) },
    onEvent(event) {
      if (event.type === 'error') errors.push(event.code)
      if (event.type !== 'state') return
      id = event.selfId
      if (event.room.match) matchId = event.room.match.id
      if (event.room.phase === 'loading') seen.emit(event.room.loading?.[id] ? 'reported' : 'loading', event.room)
    },
    onReconnecting() {
      if (++drops === 2) guest.send({ type: 'ready', matchId })
      guest.send({ type: 'progress', matchId, percent: 99 })
      guest.send({ type: 'preparing', matchId, percent: 71 })
      guest.send({ type: 'preparing', matchId, percent: 63 })
      guest.send({ type: 'progress', matchId, percent: 100 })
    },
    onClose(reason) { errors.push(reason) }
  }, url)
  const loading = async (event = 'loading'): Promise<Room> =>
    (await once(seen, event, { signal: AbortSignal.timeout(6000) }))[0]
  try {
    await leader.state('lobby')
    const started = loading()
    leader.send({ type: 'launch' })
    assert.deepEqual(await started, await leader.state('loading'))
    const sent = t.mock.method(WebSocket.prototype, 'send')
    routes[0].destroy()
    assert.deepEqual((await leader.state('loading')).disconnected, [id])
    assert.deepEqual((await leader.state('loading')).disconnected, [])
    const [reported, latest] = await Promise.all([loading('reported'), leader.state('loading')])
    assert.deepEqual(latest.loading, { [id]: { step: 'prepare', percent: 71 } })
    assert.deepEqual(reported, latest)
    routes[1].destroy()
    assert.deepEqual((await leader.state('loading')).disconnected, [id])
    assert.deepEqual((await leader.state('loading')).loading, latest.loading)
    const ready = await leader.state('loading')
    assert.deepEqual(ready.ready, [id])
    assert.equal(ready.loading, undefined)
    const commands = sent.mock.calls.map(call => JSON.parse(String(call.arguments[0])))
    assert.deepEqual(commands.filter(c => c.matchId), [
      { type: 'preparing', matchId, percent: 71 }, { type: 'ready', matchId }
    ])
    assert.deepEqual(errors, [])
  } finally {
    guest.close()
    for (const route of routes) route.destroy()
  }
})

for (const target of ['loading', 'playing', 'next match'] as const) {
  test(`a failure after ready applies only to the same loading match on reconnect to ${target}`, async t => {
    const { leader, url, code, server, games } = await lobby(t, 1)
    const routes: Duplex[] = []
    server.on('upgrade', (_req, socket) => { routes.push(socket) })
    const seen = new EventEmitter()
    const errors: string[] = []
    let id = '', matchId = ''
    const guest = connectRoom(catalog, {
      onOpen() {
        if (!id) guest.send({ type: 'join', name: 'Guest', code })
        else seen.emit('resumed')
      },
      onEvent(event) {
        if (event.type === 'error') errors.push(event.code)
        if (event.type !== 'state') return
        id = event.selfId
        if (!matchId && event.room.phase === 'loading') {
          matchId = event.room.match!.id
          guest.send({ type: 'ready', matchId })
        } else if (event.room.ready.includes(id)) seen.emit('ready')
      },
      onReconnecting() {
        guest.send({ type: 'failed', matchId })
        guest.send({ type: 'preparing', matchId, percent: 99 })
      },
      onClose(reason) { errors.push(reason) }
    }, url)
    try {
      await leader.state('lobby')
      const ready = once(seen, 'ready', { signal: AbortSignal.timeout(6000) })
      leader.send({ type: 'launch' })
      await leader.state('loading')
      await ready
      assert.deepEqual((await leader.state('loading')).ready, [id])

      // The guest last saw itself ready. Lose any intervening host updates.
      routes[0].cork()
      if (target === 'playing') {
        leader.send({ type: 'ready', matchId })
        await leader.state('loading')
        await leader.state('playing')
      } else if (target === 'next match') {
        leader.send({ type: 'return' })
        await leader.state('lobby')
        leader.send({ type: 'launch' })
        assert.notEqual((await leader.state('loading')).match!.id, matchId)
      }
      const sent = t.mock.method(WebSocket.prototype, 'send')
      const resumed = once(seen, 'resumed', { signal: AbortSignal.timeout(6000) })
      routes[0].destroy()
      const phase = target === 'playing' ? 'playing' : 'loading'
      assert.deepEqual((await leader.state(phase)).disconnected, [id])
      assert.deepEqual((await leader.state(phase)).disconnected, [])
      await resumed
      const commands = sent.mock.calls.map(call => JSON.parse(String(call.arguments[0])))
      assert.deepEqual(commands.filter(c => c.matchId), target === 'loading' ? [{ type: 'failed', matchId }] : [])
      if (target === 'loading') assert.equal((await leader.state('lobby')).note, 'Guest could not load the game.')
      assert.equal(games.length, target === 'playing' ? 1 : 0)
      assert.deepEqual(errors, [])
    } finally {
      guest.close()
      for (const route of routes) route.destroy()
    }
  })
}

test('an owner who reconnects last can queue ready and send input as soon as play starts', async t => {
  const { connect, url, games, server } = await service(t)
  const seen = new EventEmitter()
  const routes: Duplex[] = []
  server.on('upgrade', (_req, socket) => { routes.push(socket) })
  let ownerId = '', matchId = '', drops = 0
  const errors: string[] = []
  const owner = connectRoom(catalog, {
    onOpen() { if (!ownerId) owner.send({ type: 'create', gameId: 'example', name: 'Owner' }) },
    onEvent(event) {
      if (event.type === 'error') errors.push(event.code)
      if (event.type !== 'state') return
      const { room, selfId } = event
      if (!ownerId) {
        ownerId = selfId
        seen.emit('created', room.code)
      }
      if (room.phase === 'loading' && room.ready.length === 7 && !drops) routes[0].destroy()
      if (room.phase === 'playing') {
        owner.send({ type: 'data', matchId, payload: Uint8Array.of(42) })
        owner.send({ type: 'return' }) // Close the round after the input on the same connection.
      }
    },
    onReconnecting() {
      drops++
      owner.send({ type: 'ready', matchId })
    },
    onClose(reason) { errors.push(reason) }
  }, url)
  try {
    const [code] = await once(seen, 'created', { signal: AbortSignal.timeout(6000) })
    const guests: Client[] = []
    for (let i = 0; i < 7; i++) {
      const guest = await connect()
      guests.push(guest)
      guest.send({ type: 'join', name: 'Guest ' + i, code })
      await state(guests, 'lobby')
    }
    owner.send({ type: 'launch' })
    matchId = (await state(guests, 'loading')).match!.id
    for (const guest of guests) {
      guest.send({ type: 'ready', matchId })
      assert.equal((await state(guests, 'loading')).ready.at(-1), guest.id)
    }
    assert.deepEqual((await state(guests, 'loading')).disconnected, [ownerId])
    assert.deepEqual((await state(guests, 'loading')).disconnected, [])
    const ready = await state(guests, 'loading')
    assert.deepEqual(ready.ready, [...guests.map(g => g.id), ownerId])
    const playing = await state(guests, 'playing')
    assert.equal(playing.match?.id, matchId)
    assert.equal(playing.hostId, ownerId)
    await state(guests, 'lobby')
    assert.equal(games.length, 1)
    assert.deepEqual(games[0].inputs.map(i => [i.id, [...i.payload]]), [[ownerId, [42]]])
    assert.equal(drops, 1)
    assert.deepEqual(errors, [])
  } finally {
    owner.close()
    for (const route of routes) route.destroy()
  }
})

test('a guest missing a score change gets the whole room on resume, then follows new updates', async t => {
  const { leader, id, routes, games, matchId, playing, close, errors, counts } = await pair(t)
  try {
    const { output } = games[0]
    let updated = playing()
    output.update({ [id]: 1 })
    assert.deepEqual((await leader.state('playing')).scores, { [id]: 1 })
    const first = await updated
    assert.deepEqual(first.scores, { [id]: 1 })

    // Drop the link after the host sends the next score, before this client sees it.
    routes[0].cork()
    output.update({ [id]: 2 })
    assert.deepEqual((await leader.state('playing')).scores, { [id]: 2 })
    const resumed = playing()
    routes[0].destroy()
    assert.deepEqual((await leader.state('playing')).disconnected, [id])
    const full = await leader.state('playing')
    assert.deepEqual(await resumed, full)
    assert.equal(full.match?.id, matchId)
    assert.deepEqual(full.scores, { [id]: 2 })
    assert.deepEqual(counts(), { opens: 2, drops: 1 })

    updated = playing()
    output.update({ [leader.id]: 3 })
    assert.deepEqual(await updated, await leader.state('playing'))
    assert.deepEqual(first.scores, { [id]: 1 })
    assert.deepEqual(errors, [])
  } finally { close() }
})

for (const mode of ['second interruption', 'watchdog retry']) {
  test('a ' + mode + ' before the first resume reply preserves the same seat and round', async t => {
    const { leader, guest, id, routes, games, matchId, playing, close, errors, counts } = await pair(t, true)
    try {
      routes[0].destroy()
      assert.deepEqual((await leader.state('playing')).disconnected, [id])
      assert.deepEqual((await leader.state('playing')).disconnected, [])
      assert.deepEqual(counts(), { opens: 1, drops: 1 })
      const resumed = playing()
      if (mode === 'second interruption') routes[1].destroy()
      else {
        const late = performance.now() + 4500
        t.mock.method(performance, 'now', () => late)
      }
      assert.equal((await resumed).match?.id, matchId)
      assert.deepEqual(counts(), { opens: 2, drops: 1 })
      assert.deepEqual(errors, [])
      assert.equal(routes.length, 3)
      guest.send({ type: 'data', matchId, payload: Uint8Array.of(7) })
      guest.send({ type: 'leave' })
      let back = await leader.state()
      while (back.phase === 'playing') back = await leader.state()
      assert.equal(back.players.length, 1)
      assert(back.note.includes('Too few'))
      assert.equal(games[0].inputs.at(-1)?.id, id)
      assert.equal(games[0].inputs.at(-1)?.payload[0], 7)
    } finally { close() }
  })
}
