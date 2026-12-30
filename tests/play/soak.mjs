import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { arena, matchBudgetMs, shortMatchRules } from './arena.mjs'
import { LiveInput } from './live.ts'
import { host } from '../host.mjs'
import { connectRoom } from '../../web/network.ts'

// Use the same transport and game clients as a browser. The only substitute is
// the input device. Arena supplies a player that reacts to the last snapshot.
const { values } = parseArgs({ options: {
  dist: { type: 'string', default: 'dist' }, map: { type: 'string' },
  rounds: { type: 'string' }, players: { type: 'string', default: '4' },
  delay: { type: 'string', default: '0' },
  seconds: { type: 'string', default: '30' }, complete: { type: 'boolean' }
} })
const out = resolve(values.dist)
const { catalog, game, driver: { createHeadlessClient, unpackInput } } = await arena(out)
const maps = game.maps.filter(map => !values.map || map.id === values.map)
assert.ok(maps.length, 'Unknown Arena map')
const count = Number(values.players), rounds = Number(values.rounds ?? Math.max(2, maps.length)), seconds = Number(values.seconds)
const delays = values.delay.split(',').map(d => /^\d+$/.test(d) ? Number(d) : NaN)
assert.ok(Number.isInteger(count) && count >= 2 && count <= 8)
assert.ok(Number.isInteger(rounds) && rounds >= 1)
assert.ok(Number.isInteger(seconds) && seconds >= 6)
assert.ok(delays.length === 1 || delays.length === count, 'Give one delay for everyone or one per player')
assert.ok(delays.every(d => d >= 0 && d <= 250), 'Each one-way delay must be 0 to 250 ms')

let peakBytes = 0, busyMs = 0, elapsedMs = 0
const service = await host(out, '127.0.0.1', ({ bytes, workMs, elapsedMs: span }) => {
  peakBytes = Math.max(bytes, peakBytes)
  busyMs += workMs
  elapsedMs += span
}, './play/usage.mjs')
const seats = []
const played = new Set()
let fault
const failed = error => { fault ??= error }
const all = test => seats.every(test)
async function until(description, condition, limit = 15_000) {
  const end = performance.now() + limit
  while (!condition()) {
    if (fault) throw fault
    if (performance.now() > end) throw new Error((typeof description === 'function' ? description() : description) + ' timed out')
    await delay(15)
  }
  if (fault) throw fault
}

// Cut one player's active TCP connection without closing their app or issuing
// 'leave'. A fresh connection must use the real, in-memory recovery credential.
async function route(oneWay) {
  const port = Number(new URL(service.base).port)
  const open = new Set()
  const bytes = { up: 0, down: 0 }
  const server = createServer(client => {
    const remote = createConnection(port, '127.0.0.1')
    const drop = () => {
      open.delete(drop)
      client.destroy()
      remote.destroy()
    }
    open.add(drop)
    for (const socket of [client, remote]) {
      socket.on('error', drop)
      socket.on('close', drop)
      socket.setNoDelay(true)
    }
    // Apply the same delay in both directions. Each chunk keeps its place in
    // the TCP stream and incurs one delay, even with other chunks in flight.
    function forward(from, to, direction) {
      from.on('data', data => {
        bytes[direction] += data.byteLength
        const deliver = () => {
          if (to.destroyed || to.write(data) || from.isPaused()) return
          from.pause()
          to.once('drain', () => from.resume())
        }
        if (oneWay) setTimeout(deliver, oneWay)
        else deliver()
      })
    }
    forward(client, remote, 'up')
    forward(remote, client, 'down')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'ws://127.0.0.1:' + server.address().port + '/ws',
    oneWay,
    bytes,
    cut() {
      assert.equal(open.size, 1)
      for (const drop of open) drop()
    },
    close() {
      server.close()
      for (const drop of open) drop()
    }
  }
}

// Millisecond or millimetre bins bound the memory needed for an overnight run.
function samples(limit = 2000) {
  const bins = new Uint32Array(limit + 1)
  let count = 0
  return {
    get count() { return count },
    add(value) {
      assert.ok(Number.isFinite(value) && value >= 0)
      bins[Math.min(limit, Math.round(value))]++
      count++
    },
    percentile(p) {
      if (!count) return null
      let n = Math.ceil(count * p)
      return bins.findIndex(tally => (n -= tally) <= 0)
    }
  }
}

async function joinParty(number) {
  const name = 'Pilot ' + number
  const code = seats[0]?.room.code
  // The replacement guest inherits the departing player's link conditions.
  const link = await route(delays[(number - 1) % delays.length])
  const seat = { name, link, recoveries: 0 }
  seats.push(seat)
  seat.socket = connectRoom(catalog, {
    onOpen() {
      if (seat.id) seat.recoveries++
      else seat.socket.send(code ? { type: 'join', name, code } : { type: 'create', name, gameId: 'arena' })
    },
    onEvent(event) {
      if (event.type === 'error') return failed(new Error(name + ' ' + event.message))
      if (event.type === 'state') {
        seat.id ??= event.selfId
        seat.room = event.room
        // A later return request can clear the host's failure note.
        if (seat.room.note) failed(new Error(name + ' ' + seat.room.note))
        if (seat.id !== event.selfId || (code && event.room.code !== code)) failed(new Error('Seat changed'))
      } else {
        try {
          assert.equal(event.matchId, seat.match)
          const now = performance.now()
          if (seat.lastSnapshot !== undefined) seat.gaps.add(now - seat.lastSnapshot)
          seat.lastSnapshot = now
          seat.game.receive(event.payload, now)
          seat.received++
        } catch (error) { failed(error) }
      }
    },
    onClose(reason) { failed(new Error(name + ' ' + reason)) }
  }, link.url)
  await until('Joining', () => all(s => s.room?.players.length === seats.length))
}

async function recover(seat, playing) {
  const before = seat.recoveries, start = performance.now()
  if (playing) seat.resumeAfter = Infinity
  seat.link.cut()
  await until('Disconnected seat', () => seats.some(s => s.room.disconnected.includes(seat.id)))
  await until('Rejoining', () => seat.recoveries === before + 1 && all(s => !s.room.disconnected.length))
  const prior = seat.received
  if (playing) await until('Resumed snapshots', () => seat.received > prior || seat.room.phase === 'lobby')
  if (playing) seat.resumeAfter = performance.now() + 1000
  return Math.round(performance.now() - start)
}

async function confirmLive(map, number, when, allowFinish = false) {
  const pending = () => seats.filter(s => !s.live.confirmedAt)
  const describe = () => map.id + ' round ' + (number + 1) + ', live input ' + when + ' for ' +
    pending().map(s => s.name + ' (tick ' + s.net?.serverTick + ', ack ' + s.net?.ack + ')').join(', ')
  await until(describe, () => !pending().length || !all(s => s.room.phase === 'playing'))
  const restored = pending().length === 0
  if (!restored && !allowFinish) throw new Error('Match ended before ' + describe())
  for (const seat of seats) seat.confirmedAtTick.push(seat.live.confirmedAt ?? null)
  return restored
}

async function play(map, number) {
  const host = seats[0]
  assert.equal(host.room.hostId, host.id)
  if (host.room.mapId !== map.id) {
    host.socket.send({ type: 'select', gameId: 'arena', mapId: map.id })
    await until('Selecting map', () => all(s => s.room.mapId === map.id))
  }
  for (const { id, min } of shortMatchRules(map)) {
    if (host.room.mapSettings[id] === min) continue
    host.socket.send({ type: 'setting', scope: 'map', id, value: min })
    await until('Changing ' + id, () => all(s => s.room.mapSettings[id] === min))
  }
  const start = performance.now()
  host.socket.send({ type: 'launch' })
  await until('Preparing', () => all(s => s.room.phase === 'loading'))
  const match = host.room.match
  assert.ok(!played.has(match.id))
  played.add(match.id)
  for (const seat of seats) {
    assert.deepEqual(seat.room.match, match)
    seat.match = match.id
    seat.gaps = samples()
    seat.rtt = samples()
    seat.offset = samples(20_000)
    seat.resumeAfter = 0
    seat.lastSnapshot = undefined
    seat.net = undefined
    seat.live = new LiveInput()
    seat.confirmedAtTick = []
    seat.sent = seat.received = seat.frames = 0
    seat.game = createHeadlessClient(match, seat.id, payload => {
      if (seat.live.awaitingInput) {
        const batch = unpackInput(payload)
        assert.ok(batch, seat.name + ' sent invalid input')
        seat.live.sent(batch)
      }
      seat.sent++
      seat.socket.send({ type: 'data', matchId: match.id, payload })
    })
  }
  const recoveryMs = [await recover(seats[(number + 1) % count], false)]
  for (const seat of seats) seat.socket.send({ type: 'ready', matchId: match.id })
  await until('Starting', () => all(s => s.room.phase === 'playing'))
  const started = performance.now()
  const rtt = samples()
  peakBytes = busyMs = elapsedMs = 0
  for (const seat of seats) seat.link.bytes.up = seat.link.bytes.down = 0
  const timer = setInterval(() => {
    for (const seat of seats) {
      if (seat.room.phase !== 'playing') continue
      try {
        const now = performance.now()
        const picture = seat.game.frame(now)
        if (!picture) continue
        const { self, net } = picture
        seat.live.frame(picture)
        assert.ok([self.x, self.y, self.z, net.rttMs, net.jitterMs, net.delayMs, net.maxError].every(Number.isFinite))
        if (net.rttMs > 0) {
          rtt.add(net.rttMs)
          seat.rtt.add(net.rttMs)
        }
        // The outstanding camera smoothing offset includes real impacts. It is
        // distinct from a single correction or the distance to the live host.
        if (picture.phase === 'live' && self.alive && now >= seat.resumeAfter) seat.offset.add(1000 * net.error)
        seat.frames++
        seat.net = net
      } catch (error) { failed(error) }
    }
  }, 16)
  let requestedReturn = false
  try {
    // The host can exchange hundreds of snapshots during the countdown.
    // Interrupt actual play. The recovered seat starts input numbering over.
    await confirmLive(map, number, 'before interruption')
    const interrupt = async () => {
      const index = recoveryMs.length
      recoveryMs.push(await recover(seats[(number + index - 1) % count], true))
      for (const seat of seats) seat.live = new LiveInput(seat.net.serverTick)
      // The first return must prove control. A later one can overlap the
      // end of play. Then require an actual result and report the gap.
      return confirmLive(map, number, index === 1 ? 'after recovery' : 'after recovery ' + index, index > 1)
    }
    await interrupt()
    let next = performance.now() - started + 22_000
    const limit = values.complete ? matchBudgetMs(match.mapSettings) : seconds * 1000
    while (all(s => s.room.phase === 'playing')) {
      if (fault) throw fault
      const elapsed = performance.now() - started
      if (elapsed >= limit) {
        assert.ok(!values.complete, map.id + ' timed out at tick ' + host.net?.serverTick)
        requestedReturn = true
        host.socket.send({ type: 'return' })
        break
      }
      if (elapsed > next) {
        if (!await interrupt()) break
        next += 22_000
      }
      await delay(50)
    }
    await until('Returning', () => all(s => s.room.phase === 'lobby'))
  } finally {
    clearInterval(timer)
    for (const seat of seats) seat.game.dispose()
  }
  const result = host.room.result
  if (!requestedReturn || result) assert.equal(result?.match.id, match.id, 'Unexpected return from ' + map.id)
  const playMs = Math.round(performance.now() - started)
  assert.ok(elapsedMs && peakBytes, 'Missing host resource samples')
  const kbps = key => Math.round(seats.reduce((total, s) => total + s.link.bytes[key], 0) * 8 / playMs)
  for (const seat of seats) {
    assert.equal(seat.room.match, null)
    assert.deepEqual(seat.room.result, result)
    assert.equal(seat.confirmedAtTick.length, recoveryMs.length)
    assert.ok(seat.received > 40 && seat.sent > 40 && seat.frames > 40, seat.name + ' inactive')
  }
  console.log(JSON.stringify({
    round: number + 1, map: map.id, players: seats.length, completed: !!result,
    readyMs: Math.round(started - start), playMs,
    oneWay: delays.length === 1 ? delays[0] : seats.map(s => s.link.oneWay),
    host: { peakMiB: Math.ceil(peakBytes / 2 ** 20), corePercent: Math.round(100 * busyMs / elapsedMs),
      inKbps: kbps('up'), outKbps: kbps('down') },
    rttMs: { p50: rtt.percentile(.5), p95: rtt.percentile(.95) },
    gapP99Ms: seats.map(s => s.gaps.percentile(.99)),
    links: seats.map(s => ({
      delayMs: s.link.oneWay, rttP95Ms: s.rtt.percentile(.95), confirmedAtTick: s.confirmedAtTick, liveFrames: s.offset.count,
      offsetP95Mm: s.offset.percentile(.95), offsetP99Mm: s.offset.percentile(.99)
    })),
    recoveryMs, sent: seats.map(s => s.sent), received: seats.map(s => s.received),
    ack: seats.map(s => s.net.ack), maxCorrection: seats.map(s => +s.net.maxError.toFixed(2))
  }))
}

try {
  for (let i = 0; i < count; i++) await joinParty(i + 1)
  for (let n = 0; n < rounds; n++) {
    await play(maps[n % maps.length], n)
    if (n + 1 === rounds) break
    const previous = seats.shift()
    previous.socket.close()
    try {
      await until('Transferring leadership', () =>
        all(s => s.room.players.length === seats.length && s.room.hostId === seats[0].id))
    } finally { previous.link.close() }
    await joinParty(count + n + 1)
  }
  console.log('PASS', played.size, played.size === 1 ? 'round with route interruptions' :
    'rounds with changing leaders and route interruptions')
} finally {
  for (const seat of seats) {
    seat.socket.close()
    seat.link.close()
  }
  await service.close()
}
