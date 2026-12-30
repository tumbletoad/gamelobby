// Optional integration with a reviewed sibling Arena checkout.
// node --import tsx tests/network/arena.mjs [map] [profile] [seconds] [seed] [players] [fill]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { defaults } from '../../sdk/catalog.ts'
import { createAuthority, createHeadlessClient } from '../../../gamelobby-arena/src/authority.ts'
import { replay } from './replay.ts'
import { distribution } from './impairment.ts'

const [mapId = 'sluice', profile = 'mixed', seconds = '30', seed = '53', seats = '8', bots = '0'] = process.argv.slice(2)
const game = JSON.parse(await readFile(new URL('../../../gamelobby-arena/game.json', import.meta.url), 'utf8'))
const map = game.maps.find(m => m.id === mapId)
assert(map && Number(seats) >= map.minPlayers && Number(seats) <= map.maxPlayers)
const players = Array.from({ length: Number(seats) }, (_, index) => ({
  id: 'guest-' + index, name: 'Guest ' + index,
  team: map.teams[index % map.teams.length]?.id ?? null,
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
const conditions = players.map((_, i) => {
  const clean = { rttMs: 4, fps: 120, ordered: true }
  switch (profile) {
    case 'clean': return clean
    case 'slow': return { ...clean, fps: [144, 120, 90, 75, 60, 45, 30, 20][i] }
    case 'stalls': return i === 1 ? { rttMs: 64, jitterMs: 4, ordered: true, stalls } : clean
    case 'loss': return { rttMs: 90, jitterMs: 30, loss: .05, duplicate: .02, fps: 60 }
    case 'mixed': return {
      rttMs: [0, 20, 45, 65, 90, 120, 170, 240][i], fps: [144, 120, 90, 75, 60, 45, 30, 20][i],
      jitterMs: i * 2, ordered: i % 2 === 0, loss: i % 2 === 0 ? 0 : .02 * (i - 1),
      duplicate: i % 2 === 0 ? 0 : .01, stalls: i === 4 ? stalls : []
    }
    default: throw new Error('Choose clean, slow, stalls, loss, or mixed.')
  }
})

const stats = new Map(players.map(p => [p.id, {
  error: [], latest: null, age: [], resets: 0, lastAckAt: 0, longestAckGap: 0,
  liveFrames: 0, path: 0, prior: null, hits: 0, deaths: 0
}]))
const report = replay({
  createAuthority, createHeadlessClient, match, seed: Number(seed), seconds: Number(seconds), conditions,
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
      s.error.push(net.error)
      s.age.push(now - net.serverTick * 1000 / 120)
      if (s.prior && self.alive && !frame.spawn) {
        s.path += Math.hypot(self.x - s.prior.x, self.y - s.prior.y, self.z - s.prior.z)
      }
    }
    s.prior = self.alive ? { x: self.x, y: self.y, z: self.z } : null
    for (const event of frame.events) {
      if (event.type === 'hit' && event.attacker === self.slot) s.hits++
      if (event.type === 'death' && event.slot === self.slot) s.deaths++
    }
    s.latest = { ...net }
    s.tally = { ...frame.tally[self.slot] }
  }
})
for (const player of report.players) {
  const s = stats.get(player.id)
  assert(player.rendered > 0 && player.inputs.sent > 0, 'No active client')
  Object.assign(player, {
    liveFrames: s.liveFrames, movementMetres: s.path, reportedHits: s.hits, reportedDeaths: s.deaths,
    tally: s.tally, resets: s.resets, ackGapMs: Math.max(s.longestAckGap, report.elapsedMs - s.lastAckAt),
    latest: s.latest, correctionMetres: distribution(s.error), snapshotAgeMs: distribution(s.age)
  })
}
console.log(JSON.stringify({ mapId, profile, conditions, bots: Number(bots), ...report },
  (_, value) => typeof value === 'number' ? Math.round(value * 1000) / 1000 : value, 2))
