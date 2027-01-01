import assert from 'node:assert/strict'
import { test } from 'node:test'

const { mapsForParty } = await import(new URL('../play/arena.mjs', import.meta.url).href)

test('a rotation includes exactly the maps that accept the whole party, in catalog order', () => {
  const duel = { id: 'duel', name: 'Duel', minPlayers: 2, maxPlayers: 2 }
  const short = { id: 'short', name: 'Short course', minPlayers: 2, maxPlayers: 6 }
  const large = { id: 'large', name: 'Long course', minPlayers: 4, maxPlayers: 8 }
  const game = { maps: [duel, short, large] }

  assert.deepEqual(mapsForParty(game, 2), [duel, short])
  assert.deepEqual(mapsForParty(game, 4), [short, large])
  assert.deepEqual(mapsForParty(game, 6), [short, large])
  assert.deepEqual(mapsForParty(game, 8), [large])
  assert.throws(() => mapsForParty({ maps: [short] }, 8), /No Arena map/)
  assert.deepEqual(mapsForParty(game, 4, 'large'), [large])
  assert.throws(() => mapsForParty(game, 4, 'duel'), /Duel takes exactly 2 players/)
  assert.throws(() => mapsForParty(game, 2, 'large'), /Long course takes 4–8 players/)
  assert.throws(() => mapsForParty(game, 4, 'missing'), /Unknown Arena map/)
})
