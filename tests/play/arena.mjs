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
