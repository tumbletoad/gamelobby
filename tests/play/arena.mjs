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
