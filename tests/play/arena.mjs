import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Match the wire format of the tested release, even while the next one is under development. */
export async function arena(out) {
  const catalog = JSON.parse(await readFile(join(out, 'catalog.json')))
  const index = catalog.games.findIndex(g => g.id === 'arena')
  assert.ok(index >= 0, 'Stage Arena before running this test')
  const driver = await import(pathToFileURL(join(out, 'game-' + index + '.mjs')))
  return { catalog, game: catalog.games[index], driver }
}

/** A rotation belongs to one party. Never substitute another map for an explicit request. */
export function mapsForParty(game, count, requested) {
  const options = game.maps.filter(m => requested === undefined || m.id === requested)
  assert.ok(options.length, 'Unknown Arena map ' + requested)
  const maps = options.filter(m => count >= m.minPlayers && count <= m.maxPlayers)
  if (requested !== undefined && !maps.length) {
    const { name, minPlayers, maxPlayers } = options[0]
    const range = minPlayers === maxPlayers ? 'exactly ' + minPlayers : minPlayers + '–' + maxPlayers
    throw new Error(name + ' takes ' + range + ' players. Requested ' + count + '.')
  }
  assert.ok(maps.length, 'No Arena map supports ' + count + ' players')
  for (const map of options) {
    if (!maps.includes(map)) console.log('Skipping', map.name, 'for this party of', count)
  }
  return maps
}

/** Use the shortest published match settings without making the game clock run faster. */
export function shortMatchRules(map) {
  const targets = new Set(['minutes', 'target', 'floods', 'rounds'])
  return map.settings.filter(s => s.kind === 'number' && targets.has(s.id))
}

export function matchBudgetMs(settings) {
  // Counterweight can take twice the target plus one elimination rounds, including ties.
  if (settings.rounds) return ((2 * settings.rounds + 1) * 100 + 45) * 1000
  // Allow time for a tied Sluice to go into overtime, the countdown and results.
  return ((settings.minutes ?? 10) * 60 + 140) * 1000
}
