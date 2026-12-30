import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { parseAdmission, sharingExpired, sharingStopped } from '../../relay/wire.ts'
import { play, state, type Client } from '../rooms/support.ts'
import { fresh, revision, setup } from './support.ts'

async function share(t: TestContext) {
  const local = await setup(t)
  const pub = local.controller()
  pub.receive(local.enroll)
  pub.receive(local.open)
  await pub.next('connecting')
  const live = await pub.next('on')
  assert(live.until && live.until > Date.now())
  const invite = await pub.invite()
  const listed = await pub.next('on', s => s.links.length === 1)
  assert.deepEqual(listed.guests, [])
  assert(listed.links[0] <= Date.now() + 600_000)
  const claim = await local.admit(invite)
  const connect = (resume = false, autoPong = true) => local.guest(resume
    ? { type: 'resume', key: claim.key }
    : { type: 'ticket', ticket: claim.ticket }, autoPong)
  return { ...local, pub, live, invite, listed, claim, connectRemote: connect }
}

async function join(remote: Client, code: string, local: Client[]) {
  remote.send({ type: 'join', name: 'Remote', code })
  const room = await state([...local, remote], 'lobby')
  assert(room.players.some(p => p.id === remote.id))
}

test('disabled and malformed setup are inert, ownership precedes enrollment, and stop cancels a handshake', async t => {
  const { controller, open, enroll, owner } = await setup(t)
  const pub = controller()
  for (const data of [null, 8, [], {}, { type: 'unrelated' }, { ...enroll, origin: 'http://127.0.0.1' },
    { ...enroll, origin: enroll.origin + '/bad' }, { ...enroll, key: 'short' }, { ...enroll, extra: true }]) pub.receive(data)
  assert.deepEqual(pub.output, [])
  pub.receive(open)
  assert.equal((await pub.next('off')).error, 'refused')
  pub.receive(enroll)
  pub.receive({ ...open, playerId: owner.id.replace(/^./, c => c === '1' ? '2' : '1') })
  assert.equal((await pub.next('off')).error, 'refused')
  pub.receive(open)
  assert.equal((await pub.next('connecting')).until, null)
  pub.receive({ type: 'internet-close' })
  pub.receive({ type: 'internet-renew' })
  assert.equal((await pub.next('off')).error, null)
  pub.close()
  pub.receive(open)
  assert.deepEqual(pub.output, [])
})

test('the publisher rejects an untrusted certificate, a wrong enrollment key and an incompatible build', async t => {
  const { controller, open, enroll } = await setup(t)
  for (const [pub, settings, error] of [
    [controller(revision, Buffer.alloc(0)), enroll, 'unreachable'],
    [controller(), { ...enroll, key: fresh() }, 'refused'],
    [controller('a'.repeat(64)), enroll, 'version']
  ] as const) {
    pub.receive(settings)
    pub.receive(open)
    assert.equal((await pub.next('off')).error, error)
    pub.close()
  }
})

test('joining consumes one invitation, keeps the full Ping path and resumes in the same live round', async t => {
  const { owner, code, claim, invite, listed, connectRemote, pub, http, games } = await share(t)
  const guest = await connectRemote(false, false)
  let nonce: Buffer | undefined
  guest.socket.on('ping', value => { nonce = value })
  await join(guest, code, [owner])
  const active = await pub.next('on', s => s.guests.includes(guest.id))
  assert.deepEqual(active.links, [])
  assert.equal(active.until, listed.until)
  assert.deepEqual(parseAdmission((await http('/admit', invite)).body), { ok: false, reason: 'used' })
  assert.equal((await http('/catalog.json', undefined, claim.cookie)).status, 200)
  const match = await play([owner, guest])
  const input = async (value: number) => {
    guest.data(match, value)
    const timeout = AbortSignal.timeout(2000)
    while (!games[0].inputs.some(e => e.payload[0] === value)) await wait(5, undefined, { signal: timeout })
    return games[0].inputs.at(-1)!
  }
  assert.equal((await input(1)).rttMs, 0)
  assert(nonce)
  guest.socket.pong(Buffer.alloc(2))
  assert.equal((await input(2)).rttMs, 0)
  guest.socket.pong(nonce)
  assert((await input(3)).rttMs > 0)
  const { id, token } = guest
  guest.socket.terminate()
  assert.deepEqual((await owner.state('playing')).disconnected, [id])
  const back = await connectRemote(true)
  back.send({ type: 'resume', token })
  const resumed = await state([owner, back], 'playing')
  assert.equal(resumed.match?.id, match)
  assert.equal(back.id, id)
  assert.notEqual(back.token, token)
  assert.deepEqual(games[0].events, ['lost ' + id, 'back ' + id])
  owner.send({ type: 'return' })
  await state([owner, back], 'lobby')
  const closed = once(back.socket, 'close')
  owner.send({ type: 'remove', playerId: id })
  assert.equal((await owner.state('lobby')).players.length, 1)
  await closed
  await pub.next('on', s => !s.guests.length)
  assert.equal((await http('/catalog.json', undefined, claim.cookie)).status, 403)
})

test('manual renewal keeps link expiry, guests and gameplay, and stop leaves LAN seats alone', async t => {
  const { owner, code, live, connectRemote, pub, connect, claim, http } = await share(t)
  const lan = await connect(undefined, revision)
  await join(lan, code, [owner])
  const guest = await connectRemote()
  await join(guest, code, [owner, lan])
  await pub.next('on', s => s.guests.includes(guest.id))
  const extra = await pub.invite()
  const before = await pub.next('on', s => !!s.links.length)
  const match = await play([owner, lan, guest])
  pub.receive({ type: 'internet-renew' })
  const after = await pub.next('on', s => s.until! > live.until!)
  assert.deepEqual(after.links, before.links)
  assert.deepEqual(after.guests, [guest.id])
  const closed = once(guest.socket, 'close')
  pub.receive({ type: 'internet-close' })
  pub.receive({ type: 'internet-renew' })
  assert.equal((await closed)[0], sharingStopped)
  assert.equal((await pub.next('off')).error, null)
  const remained = await state([owner, lan], 'playing')
  assert.equal(remained.match?.id, match)
  assert.deepEqual(remained.players.map(p => p.id), [owner.id, lan.id])
  const denied = await http('/catalog.json', undefined, claim.cookie)
  assert.equal(denied.status, 403)
  assert.equal(denied.relay, '1')
  assert.deepEqual(parseAdmission((await http('/admit', extra)).body), { ok: false, reason: 'offline' })
  assert(!pub.output.some(m => m.type === 'internet-state' && m.state.state !== 'off'))
})

test('a late renewal ends expired sharing and reports why without ending local play', async t => {
  const { owner, code, live, connectRemote, pub } = await share(t)
  const guest = await connectRemote()
  await join(guest, code, [owner])
  const match = await play([owner, guest])
  const closed = once(guest.socket, 'close')
  const now = t.mock.method(Date, 'now', () => live.until! + 1)
  pub.receive({ type: 'internet-renew' })
  now.mock.restore()
  assert.equal((await closed)[0], sharingExpired)
  assert.equal((await pub.next('off')).until, null)
  assert.equal((await owner.state('playing')).match?.id, match)
})
