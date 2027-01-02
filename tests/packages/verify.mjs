import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stage } from '../../scripts/stage.ts'
import { localHost } from '../host.mjs'
import { verifyGame } from '../play/verify-game.mjs'
import { definition, makeFixture } from './fixture.ts'

function largeResult() {
  const game = definition()
  const value = '🏁'.repeat(64)
  const settings = Array.from({ length: 32 }, (_, i) => ({
    kind: 'choice', id: ('field' + i).padEnd(48, 's'), label: 'Option ' + i, default: value,
    options: [{ label: 'Open', value }, { label: 'Closed', value: 'no' }]
  }))
  game.settings = game.playerSettings = game.maps[0].settings = settings
  // The host starts alone, so the party suggests the second map. The author asked for the first.
  game.maps[0].minPlayers = 2
  game.maps[0].maxPlayers = 64
  game.maps[0].stats = Array.from({ length: 31 }, (_, i) => ({
    id: ('mark' + i).padEnd(48, 's'), label: 'Mark ' + i
  }))
  return game
}

// Run the author check against a game that uses a hash for navigation.
// Its multiplayer match ends on the first tick. Its solo match fails on
// the slowest allowed first tick, which a half-second check would miss.
export async function authorChecks(browser, temp) {
  const folder = join(temp, 'author')
  const game = largeResult()
  const fixture = await makeFixture(folder, game)
  const dist = join(folder, 'dist')
  await writeFile(join(dist, 'core/media/empty.bin'), '')
  await writeFile(join(dist, 'maps/relay/shared.bin'), 'signal core')
  await writeFile(join(dist, 'maps/relay.js'), 'location.hash = "board"; enter({ id: "relay", points: 1 })')
  await writeFile(join(dist, 'authority.mjs'), `
    export function createAuthority(match, out) {
      const solo = match.players.length === 1
      // A four-seat finish plus sixty computer players needs the compact
      // result format, even though the start fits in a regular state.
      const bots = match.players.length === 4 ? Array.from({ length: 60 }, (_, i) => ({
        id: 'bot-' + i, name: 'Racer ' + i, team: null
      })) : []
      const row = Object.fromEntries(${JSON.stringify(game.maps[0].stats.map(s => s.id))}.map(id =>
        [id, -0.0000012345678901234567]))
      const scores = Object.fromEntries([...match.players, ...bots].map(p => [p.id, 0]))
      return {
        computerPlayers: bots,
        tickRate: solo ? 1 : 60,
        tick() {
          if (solo) throw Error('Deliberate first tick failure')
          out.finish(scores, {}, null, Object.fromEntries(Object.keys(scores).map(id => [id, row])))
        },
        input() {},
        dispose() {
          if (match.players.length === 3) throw Error('Deliberate disposal failure')
        }
      }
    }`)
  const out = join(temp, 'author-host')
  const catalog = await stage(out, [fixture])
  const service = await localHost(out, true)
  const prior = new Set(browser.contexts())
  try {
    assert.match(await verifyGame(browser, service, catalog, 0, 2), /2 natural results/)
    assert.match(await verifyGame(browser, service, catalog, 0, 4), /2 natural results/)
    await assert.rejects(verifyGame(browser, service, catalog, 0, 3), /dispose handler failed/)
    await assert.rejects(verifyGame(browser, service, catalog, 1, 1), /game stopped unexpectedly/)
  } finally {
    for (const context of browser.contexts()) if (!prior.has(context)) await context.close()
    await service.close()
  }
}
