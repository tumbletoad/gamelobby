import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Catalog } from '../../sdk/catalog'
import { resultDetail } from '../../server/room/diagnostic'
import { validResult, type Result } from '../../shared/protocol'
import { roundOf } from '../../web/rounds'
import { definition } from './fixture'

test('the original map determines the allowed stats, their labels and the order in history', () => {
  const source = definition()
  const game = { ...source, coreBytes: 123, maps: source.maps.map(m => ({ ...m, bytes: 42 })) }
  const catalog: Catalog = { protocolVersion: 2, revision: 'test', games: [game] }
  const [relay, double] = game.maps
  const result: Result = {
    match: {
      id: 'm', hostId: 'p', gameId: game.id, mapId: double.id, gameSettings: {}, mapSettings: {},
      players: [{ id: 'p', name: 'Remy', team: 'sun', settings: {} }]
    },
    scores: { p: 4 }, teamScores: { sun: 4 }, stats: { p: { bonus: 2, taps: 2 } }, winner: 'sun'
  }
  assert.ok(validResult(result, game, double))
  assert.deepEqual(roundOf(catalog, result, 'p', 1)?.stats,
    [{ label: 'Taps', value: 2 }, { label: 'Bonus', value: 2 }])
  const other: Result = {
    ...result, match: { ...result.match, mapId: relay.id, players: [{ ...result.match.players[0], team: null }] },
    teamScores: {}, winner: 'p'
  }
  assert.equal(validResult(other, game, relay), false)
  assert.ok(validResult({ ...other, stats: { p: { taps: 4 } } }, game, relay))

  const previous = process.env.GAMELOBBY_DEBUG
  try {
    process.env.GAMELOBBY_DEBUG = '1'
    assert.match(resultDetail(other, game, relay)!, /Undeclared stat/)
    const invalid = { ...result, stats: { p: { bonus: NaN } } }
    assert.equal(validResult(invalid, game, double), false)
    assert.match(resultDetail(invalid, game, double)!, /finite value for stat bonus/)
  } finally {
    if (previous === undefined) delete process.env.GAMELOBBY_DEBUG
    else process.env.GAMELOBBY_DEBUG = previous
  }
})
