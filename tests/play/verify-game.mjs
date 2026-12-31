// Check only GameLobby's contract. A game can be turn-based, never draw a
// canvas or finish on the very first tick. It need not expose test hooks.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURL, playURL } from '../../shared/package.ts'
import { loadingLimitMs } from '../../shared/protocol.ts'
import { noticeReader } from '../../web/network/validate.ts'
import { openParty } from './party.mjs'
import { button, scoreTable } from './seat.mjs'

async function observe(page, name, catalog) {
  const seat = { page, name, files: [], rounds: [], connections: 0 }
  const problem = message => { seat.error ??= new Error(name + ' — ' + message) }
  page.on('pageerror', e => problem(e.message))
  page.on('crash', () => problem('The browser tab crashed.'))
  page.on('response', r => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/files/')) seat.files.push(path)
    if (r.status() >= 400) problem(path + ' returned HTTP ' + r.status())
  })
  page.on('framedetached', frame => {
    if (seat.room?.phase === 'playing' && frame === seat.frame) problem('The game closed while the round was still running.')
  })
  // Forward traffic untouched. Only look at lobby notices, never game packets.
  await page.routeWebSocket('**/ws?*', client => {
    const read = noticeReader(catalog)
    const host = client.connectToServer()
    const connection = ++seat.connections
    seat.drop = () => Promise.all([client.close(), host.close()])
    host.onMessage(packet => {
      client.send(packet)
      if (typeof packet !== 'string') return
      const notice = read(packet)
      if (!notice) return problem('Invalid lobby notice.')
      const { type, selfId, room, message } = notice
      if (type === 'error') problem(message)
      if (type !== 'state') return
      if (seat.id && (seat.id !== selfId || seat.code !== room.code)) problem('Changed player or party.')
      seat.id = selfId
      seat.code = room.code
      seat.connection = connection
      seat.room = room
      const match = room.match
      if (!match) {
        if (room.note) problem(room.note)
        // Keep the first return, even if another party update arrives before
        // the next check or an End match command crosses the final score.
        const last = seat.rounds.at(-1)
        if (last?.match && !('result' in last)) last.result = room.result
        if (last?.result && !room.result) problem('The final result disappeared.')
        return
      }
      if (seat.rounds.at(-1)?.id !== match.id) seat.rounds.push({ id: match.id })
      if (room.phase === 'playing') {
        const round = seat.rounds.at(-1)
        const frame = page.frames().find(f => URL.parse(f.url())?.pathname === playURL(match.gameId, match.mapId))
        if (!frame) problem('Game frame missing at the start.')
        if (round.match && seat.frame !== frame) problem('The game frame changed during the round.')
        seat.frame = frame
        round.match ??= match
        round.ready ??= room.ready
      }
    })
  })
  return seat
}

export async function verifyGame(browser, { base, closures }, catalog, index, count) {
  const [game] = catalog.games
  const map = game.maps[index]
  const inventory = await fetch(new URL(playURL(game.id, map.id) + 'package.json', base))
  if (!inventory.ok) throw new Error('Missing package list for ' + map.name)
  const { core, map: files } = await inventory.json()
  const cold = [...new Set([...core, ...files].filter(f => f.bytes).map(f => fileURL(f.digest)))].sort()
  const seats = []
  const [host] = await openParty(browser, base, index, count, async (page, name) => {
    seats.push(await observe(page, name, catalog))
  })
  function check() {
    for (const seat of seats) {
      if (seat.error) throw seat.error
      if (seat.page.isClosed()) throw new Error(seat.name + ' closed before the check finished.')
    }
  }
  async function until(description, predicate, timeout = 15_000) {
    const end = performance.now() + timeout
    for (;;) {
      check()
      if (seats.every(predicate)) return
      if (performance.now() >= end) {
        throw new Error('Timed out waiting for ' + description + ' on ' +
          seats.filter(s => !predicate(s)).map(s => s.name).join(', '))
      }
      await delay(50)
    }
  }
  const home = seat => seat.room?.phase === 'lobby' && seat.room.players.length === count
  await until('the complete party', home)
  const ids = seats.map(s => s.id).sort()
  assert.equal(new Set(ids).size, count, 'Every player needs a separate seat')
  for (const seat of seats) assert.equal(seat.files.length, 0, 'Choosing a map fetched game files')

  let recovered = false, finishes = 0
  for (let i = 0; i < 2; i++) {
    const prior = closures.length
    await button(host, seats[0].room.result ? 'Rematch' : 'Launch').click()
    await until('all players to start ' + map.name, s => s.rounds[i]?.match, loadingLimitMs + 5000)
    const match = seats[0].rounds[i].match
    assert.equal(match.gameId, game.id)
    assert.equal(match.mapId, map.id)
    assert.deepEqual(match.players.map(p => p.id).sort(), ids)
    for (const seat of seats) {
      const round = seat.rounds[i]
      assert.deepEqual(round.match, match, seat.name + ' received a different match')
      assert.deepEqual([...round.ready].sort(), ids, 'A seat was missing at the start')
      assert.deepEqual(seat.files.splice(0).sort(), i ? [] : cold, seat.name +
        (i ? ' requested game files again' : ' did not load exactly the core and chosen map'))
    }
    // A valid game may tick only once a second.
    await delay(1350)
    check()
    const guest = seats[1]
    if (i === 0 && guest && seats.every(s => s.room.phase === 'playing')) {
      const connection = guest.connection
      await guest.drop()
      await until('the guest to rejoin', s => s !== guest || s.connection > connection)
      if (guest.room.phase === 'playing') {
        assert.equal(guest.room.match.id, match.id)
        await delay(350)
        check()
        recovered = true
      }
    }
    // A natural result can arrive while the host is pressing End match.
    if (seats[0].room.phase === 'playing') {
      try {
        for (const action of ['End match', 'End for everyone?']) await button(host, action).click({ timeout: 3000 })
      } catch (error) {
        if (seats[0].room.result?.match.id !== match.id) throw error
      }
    }
    await until('return to the party', s => home(s) && !s.room.disconnected.length && 'result' in s.rounds[i])
    // The host removes the frame before the authority finishes dispose().
    await until('the game simulation to close', () => closures.length > prior, 5000)
    const { failed, code } = closures[prior]
    if (failed === 'dispose') throw new Error('The dispose handler failed.')
    if (failed || code !== 0) throw new Error('The game simulation did not shut down cleanly.')
    const result = seats[0].rounds[i].result
    if (result) {
      assert.equal(result.match.id, match.id)
      finishes++
    }
    for (const seat of seats) {
      await seat.page.locator('iframe').waitFor({ state: 'detached' })
      assert.deepEqual(seat.rounds[i].result, result, 'Players returned with different results')
      assert.deepEqual(seat.room.result, result, 'The result changed in the party')
      if (result) await scoreTable(seat.page).waitFor()
      assert.equal(seat.files.length, 0, 'Unexpected game download after the start')
    }
    check()
  }
  return [game.name, map.name, count === 1 ? '1 player' : count + ' players', cold.length + ' files per player then zero',
    recovered ? 'guest rejoined during play' : 'no live reconnect checked',
    finishes + ' natural results', (2 - finishes) + ' host stops'].join(' · ')
}
