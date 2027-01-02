import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { validVisitHello, validVisitRoute } from '../../shared/visit'
import { catalog } from '../rooms/support.ts'

const key = 'x'.repeat(43)
const operator = 'http://127.0.0.1:5000'
const server = {
  id: 'a'.repeat(32), name: 'Server aaaaaa', gameId: 'example', mapId: 'solo', version: catalog.games[0].version,
  players: 1, places: catalog.games[0].maps[0].maxPlayers, space: 63, spectators: 0, accountsOnly: false, password: true
}
const visit = { type: 'visit', operator, name: 'Kestrel', choice: 'play', server }
const party = { id: randomUUID(), ticket: key }

test('a visit names an exact destination, opt-in role and at most one party invitation', () => {
  const valid = (hello: unknown) => validVisitHello(catalog, operator, hello)
  assert(valid(visit))
  assert(valid({ ...visit, party, choice: 'watch' }))
  assert(valid({ type: 'recover', key }))
  for (const fields of [
    { type: 'join' }, { operator: operator + '/' }, { choice: 'admin' }, { name: 'Kestrel ' },
    { key }, { account: key }, { password: 'no' }, { party: null }, { party: { ...party, name: 'Me' } },
    { party: { ...party, ticket: key + '-' } }, { party: { ...party, id: 'another' } },
    { server: { ...server, url: operator } }, { server: { ...server, password: 1 } },
    { server: { ...server, gameId: 'other', mapId: 'race' }, choice: 'watch' }
  ]) assert(!valid({ ...visit, ...fields }))
  assert(!valid({ type: 'recover', key, name: 'Kestrel' }))
  assert(!valid({ type: 'recover', key: key.slice(1) }))
})

test('the first reply has one recovery key and only protected visits have an access challenge', () => {
  const route = { type: 'route', key }
  const access = { ...route, challenge: 'a'.repeat(43) }
  assert(validVisitRoute(route, false))
  assert(validVisitRoute(access, true))
  assert(!validVisitRoute({ ...access }, false))
  assert(!validVisitRoute({ ...route }, true))
  assert(!validVisitRoute({ ...access, challenge: 5 }, true))
  assert(!validVisitRoute({ ...route, key: 'short' }, false))
  assert(!validVisitRoute({ ...access, url: operator }, true))
})
