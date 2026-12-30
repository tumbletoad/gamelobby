import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stage } from '../../scripts/stage.ts'
import { localHost } from '../host.mjs'
import { verifyGame } from '../play/verify-game.mjs'
import { makeFixture } from './fixture.ts'

// Run the author check against a game that uses a hash for navigation.
// Its multiplayer match ends on the first tick. Its solo match fails on
// the slowest allowed first tick, which a half-second check would miss.
export async function authorChecks(browser, temp) {
  const folder = join(temp, 'author')
  const fixture = await makeFixture(folder)
  const dist = join(folder, 'dist')
  await writeFile(join(dist, 'core/media/empty.bin'), '')
  await writeFile(join(dist, 'maps/relay/shared.bin'), 'signal core')
  await writeFile(join(dist, 'maps/relay.js'), 'location.hash = "board"; enter({ id: "relay", points: 1 })')
  await writeFile(join(dist, 'authority.mjs'), `
    export function createAuthority(match, out) {
      const solo = match.players.length === 1
      return {
        tickRate: solo ? 1 : 60,
        tick() {
          if (solo) throw Error('Deliberate first tick failure')
          out.finish(Object.fromEntries(match.players.map(p => [p.id, 0])))
        },
        input() {},
        dispose() {
          if (match.players.length === 3) throw Error('Deliberate disposal failure')
        }
      }
    }`)
  const out = join(temp, 'author-host')
  const { games: [game] } = await stage(out, [fixture])
  const service = await localHost(out, true)
  const prior = new Set(browser.contexts())
  try {
    assert.match(await verifyGame(browser, service, game, 0, 2), /2 natural results/)
    await assert.rejects(verifyGame(browser, service, game, 0, 3), /dispose handler failed/)
    await assert.rejects(verifyGame(browser, service, game, 0, 1), /game stopped unexpectedly/)
  } finally {
    for (const context of browser.contexts()) if (!prior.has(context)) await context.close()
    await service.close()
  }
}
