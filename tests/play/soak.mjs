import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { host } from '../host.mjs'
import { connectRoom } from '../../web/network.ts'

// Use the same transport and game clients as a browser. The only substitute is
// the input device. Arena supplies a player that reacts to the last snapshot.
const { values } = parseArgs({ options: {
  dist: { type: 'string', default: 'dist' }, map: { type: 'string' },
  rounds: { type: 'string', default: '2' }, players: { type: 'string', default: '4' },
  delay: { type: 'string', default: '0' },
  seconds: { type: 'string', default: '30' }, complete: { type: 'boolean' }
} })
const out = resolve(values.dist)
const catalog = JSON.parse(await readFile(join(out, 'catalog.json')))
const index = catalog.games.findIndex(g => g.id === 'arena')
assert.ok(index >= 0, 'Stage Arena before running this test')
const maps = catalog.games[index].maps.filter(map => !values.map || map.id === values.map)
assert.ok(maps.length, 'Unknown Arena map')
const { createHeadlessClient } = await import(pathToFileURL(join(out, 'game-' + index + '.mjs')))
const count = Number(values.players), rounds = Number(values.rounds), seconds = Number(values.seconds)
const oneWay = Number(values.delay)
assert.ok(Number.isInteger(count) && count >= 2 && count <= 8)
assert.ok(Number.isInteger(rounds) && rounds >= 1)
assert.ok(Number.isInteger(seconds) && seconds >= 6)
assert.ok(Number.isInteger(oneWay) && oneWay >= 0 && oneWay <= 250)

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
    if (performance.now() > end) throw new Error(description + ' timed out')
    await delay(15)
  }
  if (fault) throw fault
}

// Cut one player's active TCP connection without closing their app or issuing
// 'leave'. A fresh connection must use the real, in-memory recovery credential.
async function route() {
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

// Millisecond bins keep the sample space bounded, even for an overnight run.
function samples() {
  const bins = new Uint32Array(2001)
  let count = 0
  return {
    add(ms) {
      assert.ok(Number.isFinite(ms) && ms >= 0)
      bins[Math.min(2000, Math.round(ms))]++
      count++
    },
    percentile(p) {
      let n = Math.ceil(count * p)
      return bins.findIndex(tally => (n -= tally) <= 0)
    }
  }
}

async function joinParty(number) {
  const name = 'Pilot ' + number
  const code = seats[0]?.room.code
  const link = await route()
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
  seat.link.cut()
  await until('Disconnected seat', () => seats.some(s => s.room.disconnected.includes(seat.id)))
  await until('Rejoining', () => seat.recoveries === before + 1 && all(s => !s.room.disconnected.length))
  const prior = seat.received
  if (playing) await until('Resumed snapshots', () => seat.received > prior || seat.room.phase === 'lobby')
  return Math.round(performance.now() - start)
}

async function play(map, number) {
  const host = seats[0]
  assert.equal(host.room.hostId, host.id)
  if (host.room.mapId !== map.id) {
    host.socket.send({ type: 'select', gameId: 'arena', mapId: map.id })
    await until('Selecting map', () => all(s => s.room.mapId === map.id))
  }
  for (const { id, min } of map.settings.filter(s => s.id === 'minutes' || s.id === 'target')) {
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
    seat.lastSnapshot = undefined
    seat.sent = seat.received = seat.frames = 0
    seat.game = createHeadlessClient(match, seat.id, payload => {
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
        const picture = seat.game.frame(performance.now())
        if (!picture) continue
        const { self, net } = picture
        assert.ok([self.x, self.y, self.z, net.rttMs, net.jitterMs, net.delayMs, net.maxError].every(Number.isFinite))
        if (net.rttMs > 0) rtt.add(net.rttMs)
        seat.frames++
        seat.net = net
      } catch (error) { failed(error) }
    }
  }, 16)
  try {
    let next = 2500
    // A tied Sluice can play another 90 seconds, plus countdown and results.
    const limit = values.complete ? (match.mapSettings.minutes ?? 10) * 60 + 140 : seconds
    while (all(s => s.room.phase === 'playing')) {
      if (fault) throw fault
      const elapsed = performance.now() - started
      if (elapsed >= limit * 1000) {
        assert.ok(!values.complete, map.id + ' timed out at tick ' + host.net?.serverTick)
        host.socket.send({ type: 'return' })
        break
      }
      if (elapsed > next) {
        recoveryMs.push(await recover(seats[(number + recoveryMs.length - 1) % count], true))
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
  const playMs = Math.round(performance.now() - started)
  assert.ok(elapsedMs && peakBytes, 'Missing host resource samples')
  const kbps = key => Math.round(seats.reduce((total, s) => total + s.link.bytes[key], 0) * 8 / playMs)
  if (values.complete) assert.equal(result?.match.id, match.id, host.room.note)
  for (const seat of seats) {
    assert.equal(seat.room.match, null)
    assert.deepEqual(seat.room.result, result)
    assert.ok(seat.received > 40 && seat.sent > 40 && seat.frames > 40 && seat.net.ack > 0, seat.name + ' inactive')
  }
  console.log(JSON.stringify({
    round: number + 1, map: map.id, players: seats.length, completed: !!result,
    readyMs: Math.round(started - start), playMs, oneWay,
    host: { peakMiB: Math.ceil(peakBytes / 2 ** 20), corePercent: Math.round(100 * busyMs / elapsedMs),
      inKbps: kbps('up'), outKbps: kbps('down') },
    rttMs: { p50: rtt.percentile(.5), p95: rtt.percentile(.95) },
    gapP99Ms: seats.map(s => s.gaps.percentile(.99)),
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
  console.log('PASS', played.size, 'rounds with changing leaders and route interruptions')
} finally {
  for (const seat of seats) {
    seat.socket.close()
    seat.link.close()
  }
  await service.close()
}
