import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import type { Room } from '../../shared/protocol.ts'
import { connectRoom } from '../../web/network.ts'
import { catalog, service } from '../rooms/support.ts'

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
    host.send({ type: 'launch' })
    const replaced = await confirmed('Seventh')
    assert.equal(replaced.queue.length, 2)
    assert.equal(replaced.phase, 'lobby')
    assert.equal(errors.length, 7)
  } finally {
    // This client is outside service.connect. Close it before the service waits for its server.
    host.close()
  }
})
