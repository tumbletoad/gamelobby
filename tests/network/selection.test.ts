import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { Socket } from 'node:net'
import { test } from 'node:test'
import { trackSources } from '../../relay/operator-limits.ts'
import { advanceDelay, guestLimit, type Room } from '../../shared/protocol.ts'
import { connectRoom } from '../../web/network.ts'
import { askAgain } from '../../web/network/internet.ts'
import { catalog, service } from '../rooms/support.ts'

test('late friends can retry within a break even behind a shared relay address', t => {
  assert.equal(askAgain(300, false), 2000)
  const jitter = t.mock.method(Math, 'random', () => 1)
  for (const tries of [0, 1, 300]) assert(askAgain(tries, true) < advanceDelay - 1000)
  jitter.mock.mockImplementation(() => 0)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const sources = trackSources(guestLimit + 1)
  t.after(() => sources.close())
  const socket = new Socket()
  sources.accept(socket)
  const source = sources.of(socket)!
  for (let tries = 0; now < 600_000; tries++) {
    // One admission and one upgrade per guest, all at the earliest retry time.
    for (let i = 0; i < 2 * guestLimit; i++) assert(source.attempts())
    now += askAgain(tries, true)
  }
})

test('a late edit or launch cannot silently target another map, mode or team policy', async t => {
  const { url } = await service(t)
  const seen = new EventEmitter()
  const errors: string[] = []
  const host = connectRoom(catalog, {
    onOpen() { host.send({ type: 'create', name: 'First', mapId: 'sides' }) },
    onEvent(event) {
      if (event.type === 'error') errors.push(event.message)
      if (event.type === 'state') seen.emit(event.room.players[0].name, event.room)
    },
    onClose(message) { seen.emit('error', new Error(message)) }
  }, url)
  // Send each batch in one turn before the socket can deliver the changed selection.
  // The new name acknowledges all earlier commands on that connection.
  async function confirmed(name: string): Promise<Room> {
    const reply = once(seen, name, { signal: AbortSignal.timeout(4000) })
    if (name !== 'First') host.send({ type: 'rename', name })
    return (await reply)[0]
  }
  try {
    await confirmed('First')
    const mist = { type: 'setting', scope: 'map', id: 'mist', value: false } as const
    host.send({ type: 'select', gameId: 'example', mapId: 'bots' })
    host.send({ type: 'team', team: 'sea' })
    host.send(mist)
    host.send({ type: 'launch' })
    host.send({ type: 'setting', scope: 'player', id: 'kit', value: 'swift' })
    const next = await confirmed('Second')
    assert.equal(errors.length, 3)
    assert.equal(next.mapId, 'bots')
    assert.equal(next.players[0].team, 'sun')
    assert.equal(next.mapSettings.mist, true)
    assert.equal(next.players[0].settings.kit, 'swift')

    host.send({ type: 'select', gameId: 'example', mapId: 'solo' })
    await confirmed('Third')
    host.send({ type: 'mode', modeId: 'dash' })
    host.send(mist)
    host.send({ type: 'launch' })
    const alternative = await confirmed('Fourth')
    assert.equal(alternative.modeId, 'dash')
    assert.equal(alternative.mapSettings.mist, true)
    assert.equal(errors.length, 5)

    host.send(mist)
    host.send({ type: 'teams', policy: 'shuffle' })
    host.send({ type: 'launch' })
    const changed = await confirmed('Fifth')
    assert.equal(changed.mapSettings.mist, false)
    assert.equal(changed.teamPolicy, 'shuffle')
    assert.equal(changed.phase, 'lobby')
    assert.equal(errors.length, 6)

    host.send({ type: 'seat', seated: false })
    host.send({ type: 'seat', seated: true })
    assert.deepEqual((await confirmed('Sixth')).seats, changed.seats)
    assert.equal(errors.length, 6)

    host.send({ type: 'queue-add', gameId: 'example', mapId: 'solo', position: 'front' })
    host.send({ type: 'select', gameId: 'example', mapId: 'duel' })
    host.send({ type: 'launch' })
    const replaced = await confirmed('Seventh')
    assert.equal(replaced.queue.length, 2)
    assert.equal(replaced.phase, 'lobby')
    assert.equal(replaced.mapId, 'solo')
    assert.equal(errors.length, 8)
  } finally {
    // This client is outside service.connect. Close it before the service waits for its server.
    host.close()
  }
})
