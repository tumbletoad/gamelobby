import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DownloadStatus } from '../../shared/protocol.ts'
import { launch, lobby, play, service, state } from './support.ts'

const download = (status: DownloadStatus, mapId = 'solo') => ({ type: 'download', gameId: 'example', mapId, status } as const)
const ready = (value: boolean, expected?: string) => ({ type: 'ready-up', ready: value, expected } as const)

test('lobby badges belong to their sender, including waiting friends, and never decide when a match starts', async t => {
  const { leader, clients, games } = await lobby(t, 3)
  const [, guest, waiting] = clients
  waiting.send({ type: 'seat', seated: false })
  const chosen = await state(clients, 'lobby')
  const id = chosen.queue[0].id
  assert.deepEqual(chosen.seats, [leader.id, guest.id])
  guest.socket.send(JSON.stringify({ ...ready(true, id), playerId: leader.id }))
  guest.socket.send(JSON.stringify({ ...download({ percent: 0 }), playerId: leader.id }))
  const shown = await state(clients, 'lobby')
  assert.deepEqual(shown.readyUp, [guest.id])
  assert.deepEqual(shown.downloads, { [guest.id]: { percent: 0 } })
  assert.deepEqual(shown.ready, [])

  guest.send(ready(false))
  guest.send(download('missing'))
  const cancelled = await state(clients, 'lobby')
  assert.deepEqual(cancelled.readyUp, [])
  assert.deepEqual(cancelled.downloads, { [guest.id]: 'missing' })
  waiting.send(ready(true))
  waiting.send(download('ready'))
  const watchers = await state(clients, 'lobby')
  assert.deepEqual(watchers.readyUp, [waiting.id])
  assert.deepEqual(watchers.downloads, { [guest.id]: 'missing', [waiting.id]: 'ready' })

  leader.send({ type: 'launch' })
  const loading = await state(clients, 'loading')
  assert.deepEqual(loading.ready, [])
  assert.deepEqual(loading.readyUp, [])
  assert.deepEqual(loading.downloads, {})
  guest.send(download('ready'))
  guest.send(ready(true))
  assert.deepEqual(await guest.drain(), [])
  assert.equal(games.length, 0)
  leader.send({ type: 'return' })
  await state(clients, 'lobby')
  waiting.send({ type: 'seat', seated: true })
  await state(clients, 'lobby')
  await play(clients)
  waiting.send(ready(true))
  guest.send(download({ percent: 50 }))
  assert.deepEqual(await guest.drain(), [])
  games[0].output.finish({})
  const after = await state(clients, 'lobby')
  assert.deepEqual(after.readyUp, [])
  assert.deepEqual(after.downloads, {})
})

test('availability follows the file selection and willingness belongs to one queue entry', async t => {
  const { leader, clients } = await lobby(t)
  const guest = clients[1]
  guest.send(ready(true))
  guest.send(download({ percent: 47 }))
  const first = await state(clients, 'lobby')
  assert.deepEqual(first.readyUp, [guest.id])
  const ahead = { type: 'queue-add', position: 'front', gameId: 'example', mapId: 'solo' } as const
  guest.send({ ...ahead, position: 'end' })
  const appended = await state(clients, 'lobby')
  assert.deepEqual(appended.readyUp, first.readyUp)
  assert.deepEqual(appended.downloads, first.downloads)
  guest.send(ahead)
  const copy = await state(clients, 'lobby')
  assert.deepEqual(copy.readyUp, [])
  assert.deepEqual(copy.downloads, first.downloads)
  guest.send(ready(true, first.queue[0].id))
  guest.send(download({ percent: 47 }))
  guest.send(download('ready', 'duel'))
  guest.send({ ...download('ready'), gameId: 'other' })
  guest.send({ type: 'rename', name: 'Updated' })
  const stable = await state(clients, 'lobby')
  assert.deepEqual(stable.readyUp, [])
  assert.deepEqual(stable.downloads, first.downloads)
  guest.send(ready(true, copy.queue[0].id))
  guest.send(download({ percent: 100 }))
  const downloaded = await state(clients, 'lobby')
  assert.deepEqual(downloaded.readyUp, [guest.id])
  assert.deepEqual(downloaded.downloads, { [guest.id]: { percent: 100 } })
  leader.send({ type: 'mode', modeId: 'pairs' })
  const changed = await state(clients, 'lobby')
  assert.deepEqual(changed.readyUp, [])
  assert.deepEqual(changed.downloads, downloaded.downloads)
  guest.send(ready(true, copy.queue[0].id))
  guest.send({ type: 'rename', name: 'Still choosing' })
  assert.deepEqual((await state(clients, 'lobby')).readyUp, [])
  guest.send(ready(true, copy.queue[0].id + '/pairs'))
  assert.deepEqual((await state(clients, 'lobby')).readyUp, [guest.id])
  leader.send({ type: 'select', gameId: 'example', mapId: 'duel' })
  const other = await state(clients, 'lobby')
  assert.deepEqual(other.downloads, {})
  guest.send(download('ready'))
  guest.send(download('missing', 'duel'))
  const current = await state(clients, 'lobby')
  assert.deepEqual(current.downloads, { [guest.id]: 'missing' })
  await launch(clients)
})

test('connection changes and departures remove only the affected reports', async t => {
  const { leader, clients, connect } = await lobby(t)
  const guest = clients[1]
  leader.send(download('ready'))
  leader.send(ready(true))
  await state(clients, 'lobby')
  const check = (room: Awaited<ReturnType<typeof state>>) => {
    assert.deepEqual(room.downloads, { [leader.id]: 'ready' })
    assert.deepEqual(room.readyUp, [leader.id])
  }
  for (const drop of [false, true]) {
    const current = clients[1]
    current.send(download('ready'))
    current.send(ready(true))
    await state(clients, 'lobby')
    if (drop) {
      current.socket.terminate()
      check(await leader.state('lobby'))
    }
    const back = await connect()
    back.send({ type: 'resume', token: current.token })
    clients[1] = back
    check(await state(clients, 'lobby'))
    assert.equal(back.id, guest.id)
  }
  clients[1].send(ready(true))
  clients[1].send(download('ready'))
  await state(clients, 'lobby')
  clients[1].send({ type: 'leave' })
  check(await leader.state('lobby'))
})

test('an empty lobby ignores stale reports and rejects malformed badges before publication', async t => {
  const { connect } = await service(t)
  const host = await connect()
  host.send({ type: 'create', name: 'Host' })
  await host.state('lobby')
  for (const status of [true, null, 99, 'done', [], {}, { percent: -1 }, { percent: 101 }, { percent: '2' },
    { percent: 1.5 }, { percent: 1, private: true }]) await host.rejected(JSON.stringify({ ...download('missing'), status }))
  for (const command of [{ ...ready(true), ready: 1 }, { ...ready(true), expected: {} },
    { ...download('ready'), mapId: null }, { ...download('ready'), gameId: 2 }]) {
    await host.rejected(JSON.stringify(command))
  }
  host.send(ready(true))
  host.send(download('ready'))
  host.send({ type: 'select', gameId: 'example', mapId: 'solo' })
  const first = await host.state('lobby')
  assert.deepEqual(first.readyUp, [])
  assert.deepEqual(first.downloads, {})
  host.send(download('ready'))
  host.send(ready(true))
  await host.state('lobby')
  host.send({ type: 'queue-remove', id: first.queue[0].id })
  const empty = await host.state('lobby')
  assert.deepEqual(empty.readyUp, [])
  assert.deepEqual(empty.downloads, {})
})
