import { resolve } from 'node:path'
import { publishHost } from './publish.ts'
import { stage } from './stage.ts'

// Only this build-time list can add code to the local game host.
const games = [{ id: 'arena', root: resolve('../gamelobby-arena'), sdk: true }]
const catalog = await publishHost('.', next => stage(next, games))
for (const game of catalog.games) {
  console.log(`${game.name} core: ${game.coreBytes} bytes`)
  for (const map of game.maps) console.log(`  ${map.name}: ${map.bytes} bytes`)
}
