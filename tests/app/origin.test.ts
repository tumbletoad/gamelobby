import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shownIn } from '../../web/documents'
import { Lobby } from '../../web/lobby'
import { catalog } from './fixtures'

Object.assign(globalThis, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } })

test('the tab of a game leads to its controls and back to the page it was on', t => {
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/') })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  const lobby = new Lobby(catalog, () => {})
  t.after(() => lobby['windows'].close())
  const at = () => [lobby.state.page, lobby.state.section, lobby.state.places.controls, lobby.state.origin?.gameId]
  lobby.show('history')
  lobby.openDocument({ kind: 'guide', id: 'arena' })
  lobby.openDocument({ kind: 'game', id: 'arena' })
  const tab = shownIn(lobby.state.documents), { asked } = lobby.state.documents
  lobby.hideDocuments()
  lobby.tuneGame('arena', true)
  assert.deepEqual(at(), ['settings', 'controls', 'arena', 'arena'])
  // Another part of Settings keeps the way back.
  lobby.turnTo('downloads')
  lobby.returnToTab()
  assert.deepEqual([lobby.state.page, lobby.state.origin], ['history', null])
  assert.equal(shownIn(lobby.state.documents), tab, 'the same tab, where the player left it')
  assert.deepEqual([lobby.state.documents.open, lobby.state.documents.asked, lobby.state.documents.tabs.length], [true, asked + 1, 2], 'it asks for the keyboard')

  // So does the map it was found by.
  lobby.openDocument({ kind: 'game', id: 'arena', map: 'sluice' })
  lobby.tuneGame('arena', true)
  lobby.returnToTab()
  assert.equal(shownIn(lobby.state.documents)?.map, 'sluice')

  // A tab that closed since opens again. Another page forgets the way back, and then it does nothing.
  lobby.tuneGame('arena', true)
  lobby.closeDocument('game/arena')
  lobby.returnToTab()
  assert.equal(shownIn(lobby.state.documents)?.kind, 'game')
  lobby.tuneGame('arena', true)
  lobby.show('games')
  lobby.returnToTab()
  assert.deepEqual([lobby.state.page, lobby.state.origin], ['games', null])
  // Its open servers are a place like that, also after a look at those of another game.
  const servers = new Lobby(catalog, () => {}, undefined, false, 'http://127.0.0.1:9')
  t.after(() => servers['windows'].close())
  servers.openDocument({ kind: 'game', id: 'arena' })
  servers.showServers('arena', true)
  void servers.findServers('tide')
  assert.deepEqual([servers.state.page, servers.state.origin?.gameId], ['servers', 'arena'])
  servers.returnToTab()
  assert.deepEqual([servers.state.page, servers.state.origin, shownIn(servers.state.documents)?.id], ['games', null, 'arena'])
  servers.showServers('arena')
  assert.equal(servers.state.origin, null, 'the rail has no way back')
  // From the library itself the rail is the way back.
  lobby.tuneGame('arena')
  assert.deepEqual(at(), ['settings', 'controls', 'arena', undefined])
})

test('what a guest had open goes with the party, and a player who leaves one keeps it', t => {
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/'), history: { replaceState() {} } })
  t.after(() => { for (const name of ['window', 'location', 'history']) Reflect.deleteProperty(globalThis, name) })
  for (const guest of [null, { host: 'relay.example', used: true }]) {
    const lobby = new Lobby(catalog, () => {})
    t.after(() => lobby['windows'].close())
    for (const problem of ['', 'The host stopped Internet sharing.']) {
      Object.assign(lobby.state, { guest })
      lobby.openDocument({ kind: 'game', id: 'arena' })
      lobby.tuneGame('arena', true)
      lobby['end'](problem)
      assert.deepEqual([lobby.state.documents.tabs.length, lobby.state.origin?.gameId], guest ? [0, undefined] : [1, 'arena'])
    }
  }
})

test('who asks for the games that do not say is asked again for the next filter', t => {
  Object.assign(globalThis, { window: new EventTarget(), location: new URL('http://localhost/') })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'location')
  })
  const lobby = new Lobby(catalog, () => {})
  t.after(() => lobby['windows'].close())
  const unsaid = () => !!lobby.state.view.unsaid
  lobby.browse({ picked: { platform: ['ios'], input: ['touch'] } })
  lobby.browse({ unsaid: true })
  lobby.browse({ text: 'a' })
  lobby.browse({ picked: { platform: [], input: ['touch'] } })
  assert.equal(unsaid(), true, 'one of its filters is still on')
  lobby.browse({ picked: { platform: [], input: [], genre: ['Shooter'] } })
  assert.equal(unsaid(), false)
  lobby.browse({ picked: { platform: ['ios'] } })
  assert.equal(unsaid(), false, 'the next filter starts without them')
})
