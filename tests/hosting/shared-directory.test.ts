import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { publisherDirectory } from '../../relay/directory/publisher'
import { createHosting } from '../../relay/hosting/service'
import { listServers } from '../../web/network/directory'
import { catalog, lobby, play, state } from '../rooms/support'
import { dedicated } from '../rooms/visitors'

async function child(t: TestContext, setup: object) {
  const worker = fork(new URL('./directory-process.ts', import.meta.url), {
    execArgv: ['--import', 'tsx'], windowsHide: true
  })
  const exited = once(worker, 'exit')
  t.after(async () => {
    const stopped = worker.killed
    const timer = setTimeout(() => worker.kill(), 4000)
    if (worker.connected) worker.disconnect()
    const [code] = await exited
    clearTimeout(timer)
    if (!stopped) assert.equal(code, 0)
  })
  const ready = once(worker, 'message', { signal: AbortSignal.timeout(8000) })
  worker.send({ catalog, ...setup })
  const [value] = await ready
  assert.equal(typeof value, 'string')
  return { value, send: (token: string) => worker.send(token), stop: () => { worker.kill(); return exited } }
}

async function shared(t: TestContext) {
  const approvals = [0, 1].map(() => randomBytes(32).toString('base64url'))
  const service = await child(t, { role: 'directory', approvals })
  const origin = service.value
  const reader = await child(t, { role: 'reader', origin })
  function search() {
    return listServers(reader.value, catalog, { gameId: 'example' })
  }
  async function rows() {
    const result = await search()
    assert(result.ok)
    return result.servers
  }
  function publisher(index: number) {
    const owner = new AbortController()
    const directory = publisherDirectory({
      catalog, origin, credential: approval => approval === owner.signal ? approvals[index] : undefined
    })
    const hosting = createHosting({ catalog, directory })
    t.after(hosting.close)
    return { hosting, approval: owner.signal, cancel: () => owner.abort() }
  }
  return { publisher, rows, search, revoke: (index: number) => service.send(approvals[index]),
    stop: service.stop, origin, approvals }
}

async function until(check: () => Promise<boolean>) {
  const signal = AbortSignal.timeout(4000)
  // Stay below the lobby reader's eight queries per second even on a slow update.
  while (!await check()) await delay(150, undefined, { signal })
}

test('independent player hosts share discovery, retain admission and withdraw separately', async t => {
  const { publisher, rows, revoke } = await shared(t)
  const one = publisher(0), two = publisher(1)
  const room = await dedicated(t), other = await dedicated(t, 'bots')
  const open = { accountsOnly: false }
  room.owner.send({ type: 'queue-add', gameId: 'example', mapId: 'coop', position: 'end' })
  await room.owner.state()
  assert.deepEqual(await rows(), [])
  assert(!await one.hosting.publish(two.approval, room.offer()!, open))
  const first = await one.hosting.publish(one.approval, room.offer()!, { ...open, password: 'testing' })
  assert(first)
  await room.owner.state('lobby')
  assert(!await one.hosting.publish(one.approval, other.offer()!, open))
  const second = await two.hosting.publish(two.approval, other.offer()!, open)
  assert(second)
  await other.owner.state('lobby')
  const [a, b] = await rows()
  assert.deepEqual([a.id, a.password, b.id, b.password], [first.id, true, second.id, false])
  assert.deepEqual(two.hosting.inspect(a), { ok: false, reason: 'gone' })
  const guest = one.hosting.visitor('local', new AbortController().signal)!
  const { arrival, client } = await room.pipe('Guest')
  assert(!await guest.approve(a, arrival))
  const permit = await guest.approve(a, arrival, 'testing')
  assert(permit)
  const joined = one.hosting.join(a, [permit])
  assert(joined.ok)
  const players = [room.owner, client]
  await state(players, 'lobby')
  first.refresh()
  await until(async () => (await rows())[0].players === 2)
  await play(players)
  room.games[0].output.finish({})
  await state(players, 'lobby')
  assert.deepEqual(one.hosting.inspect(a), { ok: false, reason: 'changed' })
  await until(async () => (await rows())[0].mapId === 'coop')
  assert.equal((await rows())[0].id, first.id)
  const ended = once(first.signal, 'abort', { signal: AbortSignal.timeout(4000) })
  revoke(0)
  await ended
  assert(joined.visits[0].signal.aborted)
  assert.deepEqual(await rows(), [b])
  second.close()
  second.close()
  await until(async () => !(await rows()).length)
  assert.equal(other.games.length, 0)
})

test('losing the directory ends only public hosting and private friends keep playing', async t => {
  const { publisher, stop, search } = await shared(t)
  const { hosting, approval } = publisher(0)
  const room = await dedicated(t)
  const friends = await lobby(t, 2)
  const host = await hosting.publish(approval, room.offer()!, { accountsOnly: false })
  assert(host)
  await room.owner.state('lobby')
  await play([room.owner])
  const match = await play(friends.clients)
  const ended = once(host.signal, 'abort', { signal: AbortSignal.timeout(4000) })
  await stop()
  await ended
  assert(room.games[0].disposed)
  assert.deepEqual(await search(), { ok: false, reason: 'unreachable' })
  friends.leader.data(match, 1)
  await friends.leader.drain()
  assert.equal(friends.games[0].inputs[0].id, friends.leader.id)
  friends.games[0].output.finish({})
  await state(friends.clients, 'lobby')
  const restarted = await shared(t)
  assert.deepEqual(await restarted.rows(), [])
  const fresh = restarted.publisher(0)
  const next = await dedicated(t)
  const again = await fresh.hosting.publish(fresh.approval, next.offer()!, { accountsOnly: false })
  assert(again && again.id !== host.id)
  assert.equal((await restarted.rows())[0].id, again.id)
})

test('a crashed publisher releases its approval for a new listing without waiting for expiry', async t => {
  const { publisher, origin, approvals, rows } = await shared(t)
  const room = await dedicated(t)
  const initial = { public: true, revision: catalog.revision, server: {
    ...room.offer()!.current(), accountsOnly: false, password: false
  } }
  const remote = await child(t, { role: 'publisher', origin, key: approvals[0], initial })
  const [stale] = await rows()
  assert.equal(stale.id, remote.value)
  await remote.stop()
  await until(async () => !(await rows()).length)
  const next = publisher(0)
  const host = await next.hosting.publish(next.approval, room.offer()!, { accountsOnly: false })
  assert(host && host.id !== stale.id)
  assert.deepEqual(next.hosting.inspect(stale), { ok: false, reason: 'gone' })
  next.cancel()
  assert(host.signal.aborted)
  await until(async () => !(await rows()).length)
})
