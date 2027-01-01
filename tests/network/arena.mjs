// Optional integration with a reviewed sibling Arena checkout.
// node --import tsx tests/network/arena.mjs [map] [profile] [seconds] [seed] [players] [fill] [teams]
// Compare 'ordered' with 'mixed' at the same seed. Both sweep latency, jitter and frame rate.
// Only 'mixed' adds application-level loss, duplicates, reordering and interruptions.
// An ordered link models delivery order. It does not simulate TCP congestion control.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { defaults } from '../../sdk/catalog.ts'
import { validResult, validRoundInfo } from '../../shared/protocol.ts'
import { createAuthority, createHeadlessClient } from '../../../gamelobby-arena/src/authority.ts'
import { replay } from './replay.ts'
import { distribution } from './impairment.ts'

const [mapId = 'sluice', profile = 'mixed', seconds = '30', seed = '53', seats = '8', bots = '0',
  teams = 'balanced'] = process.argv.slice(2)
const game = JSON.parse(await readFile(new URL('../../../gamelobby-arena/game.json', import.meta.url), 'utf8'))
const map = game.maps.find(m => m.id === mapId)
assert(map && Number.isInteger(Number(seats)) && Number(seats) >= map.minPlayers && Number(seats) <= map.maxPlayers)
assert(teams === 'balanced' || (teams === 'together' && map.teams.length > 0))
const players = Array.from({ length: Number(seats) }, (_, index) => ({
  id: 'guest-' + index, name: 'Guest ' + index,
  team: map.teams[teams === 'together' ? 0 : index % map.teams.length]?.id ?? null,
  settings: defaults(game.playerSettings)
}))
const match = {
  id: 'replay-' + seed, hostId: players[0].id, players,
  gameId: game.id, mapId, gameSettings: { ...defaults(game.settings), bots: Number(bots) },
  mapSettings: defaults(map.settings)
}

const stalls = [
  { startMs: 5500, durationMs: 190, mode: 'hold' },
  { startMs: 12000, durationMs: 900, mode: 'hold' },
  { startMs: 20000, durationMs: 1200, mode: 'drop' }
]
// A healthy stream of snapshots can hide a one-way loss of control.
const uplink = [190, 300, 450, 900, 1200, 2000].map((durationMs, index) => ({
  startMs: 5500 + index * 4000, durationMs, mode: 'hold', direction: 'uplink'
}))
const conditions = players.map((_, i) => {
  const clean = { rttMs: 4, fps: 120, ordered: true }
  switch (profile) {
    case 'clean': return clean
    case 'slow': return { ...clean, fps: [144, 120, 90, 75, 60, 45, 30, 20][i] }
    case 'stalls': return i === 1 ? { rttMs: 64, jitterMs: 4, ordered: true, stalls } : clean
    case 'uplink': return i === 1 ? { rttMs: 64, jitterMs: 4, ordered: true, fps: 60, stalls: uplink } : clean
    case 'loss': return { rttMs: 90, jitterMs: 30, loss: .05, duplicate: .02, fps: 60 }
    case 'ordered':
    case 'mixed': {
      const ordered = profile === 'ordered' || i % 2 === 0
      return {
        rttMs: [0, 20, 45, 65, 90, 120, 170, 240][i], fps: [144, 120, 90, 75, 60, 45, 30, 20][i],
        jitterMs: i * 2, ordered, loss: ordered ? 0 : .02 * (i - 1),
        duplicate: ordered ? 0 : .01, stalls: profile === 'mixed' && i === 4 ? stalls : []
      }
    }
    default: throw new Error('Choose clean, slow, stalls, uplink, loss, ordered, or mixed.')
  }
})

const stats = new Map(players.map(p => [p.id, {
  error: [], latest: null, age: [], resets: 0, lastAckAt: 0, longestAckGap: 0,
  liveFrames: 0, path: 0, prior: null, hits: 0, deaths: 0, hitDelay: [],
  expectedHits: 0, expectedDeaths: 0, events: new Map()
}]))
// A single shot can hurt several targets. Compare each notification with the
// actual server events, independently of the accuracy counter in the scoreboard.
function eventKey(e) { return [e.tick, e.type, e.attacker, e.slot].join('/') }
let authority
const report = replay({
  createAuthority(round, output) {
    authority = createAuthority(round, output)
    const advance = authority.tick.bind(authority)
    authority.tick = tick => {
      advance(tick)
      for (const e of authority.world.events) {
        if (e.type !== 'hit' && e.type !== 'death') continue
        const owner = authority.slots[e.type === 'hit' ? e.attacker : e.slot]
        if (!owner || owner.bot) continue
        const s = stats.get(owner.id)
        const key = eventKey(e)
        s.events.set(key, (s.events.get(key) ?? 0) + 1)
        if (e.type === 'hit') s.expectedHits++
        else s.expectedDeaths++
      }
    }
    return authority
  },
  createHeadlessClient, match, seed: Number(seed), seconds: Number(seconds), conditions,
  onFrame(id, frame, now) {
    const s = stats.get(id)
    const { self, net } = frame
    for (const n of [self.x, self.y, self.z, net.error, net.maxError, net.ack, net.serverTick]) {
      assert(Number.isFinite(n), 'Non-finite movement or network state')
    }
    assert(!s.latest || net.serverTick >= s.latest.serverTick, 'Client accepted an older snapshot')
    if (s.latest && net.ack < s.latest.ack) s.resets++
    if (net.ack !== s.latest?.ack) {
      s.longestAckGap = Math.max(s.longestAckGap, now - s.lastAckAt)
      s.lastAckAt = now
    }
    if (frame.phase === 'live') {
      s.liveFrames++
      // The remaining offset in the rendered position can include a confirmed push from a hit.
      // This differs from net.maxError, the largest single correction before smoothing.
      s.error.push(net.error)
      s.age.push(now - net.serverTick * 1000 / 120)
      if (s.prior && self.alive && !frame.spawn) {
        s.path += Math.hypot(self.x - s.prior.x, self.y - s.prior.y, self.z - s.prior.z)
      }
    }
    s.prior = self.alive ? { x: self.x, y: self.y, z: self.z } : null
    for (const event of frame.events) {
      if (event.type === 'hit' && event.attacker === self.slot) {
        s.hits++
        s.hitDelay.push(now - event.tick * 1000 / 120)
      } else if (event.type === 'death' && event.slot === self.slot) s.deaths++
      else continue
      const key = eventKey(event)
      const expected = s.events.get(key)
      assert(expected, 'Missing or duplicate server event for ' + key)
      if (expected === 1) s.events.delete(key)
      else s.events.set(key, expected - 1)
    }
    s.latest = { ...net }
    s.tally = { ...frame.tally[self.slot] }
  }
})
assert(validRoundInfo(report, match, map), 'Invalid computer roster or practice declaration')
if (report.result) assert(validResult(report.result, game, map), 'Invalid final score, stats or winner')
for (const player of report.players) {
  const s = stats.get(player.id)
  const slot = authority.slots.find(p => p.id === player.id)
  assert(slot && !slot.bot)
  assert.equal(map.teams[slot.team]?.id ?? null, players.find(p => p.id === player.id).team)
  const authoritative = authority.world.tally[slot.slot]
  assert(player.rendered > 0 && player.inputs.sent > 0, 'No active client')
  Object.assign(player, {
    liveFrames: s.liveFrames, movementMetres: s.path, reportedHits: s.hits, reportedDeaths: s.deaths,
    expectedHits: s.expectedHits, expectedDeaths: s.expectedDeaths, hitNoticeDelayMs: distribution(s.hitDelay),
    oldestUnseenTick: s.events.size ? Number(s.events.keys().next().value.split('/')[0]) : null,
    tally: s.tally, authoritative, resets: s.resets, ackGapMs: Math.max(s.longestAckGap, report.elapsedMs - s.lastAckAt),
    latest: s.latest, correctionMetres: distribution(s.error), snapshotAgeMs: distribution(s.age)
  })
}
console.log(JSON.stringify({ mapId, profile, conditions, bots: Number(bots), teams, ...report },
  (_, value) => typeof value === 'number' ? Math.round(value * 1000) / 1000 : value, 2))
