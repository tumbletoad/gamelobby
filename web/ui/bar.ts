import type { Controls, View } from '../interface'
import type { Room } from '../../shared/protocol'
import { button, el } from './dom'
import { SIDES, byScore, sideTotal } from './standings'

/** The 48 pixel header. During a match it is the only thing this UI puts on screen. */
export function createBar(controls: Controls) {
  const status = el('div', 'bar-status')
  const home = button('Return to room', 'quiet', () => controls.send({ type: 'return' }))
  const reconnect = button('Reconnect', 'quiet', () => controls.reconnect())
  const leave = button('Leave', 'quiet', () => controls.leave())
  const element = el('header', 'bar', el('span', 'brand', 'GameLobby'), status, el('div', 'bar-actions', reconnect, home, leave))
  let drawn = ''

  return {
    element,
    update({ room, selfId, connected, error }: View, inMatch: boolean) {
      home.hidden = !(inMatch && room?.hostId === selfId)
      home.disabled = !connected
      leave.hidden = !room
      // Outside a match the panel reports trouble, where there is space for it.
      reconnect.hidden = !inMatch || connected

      const alert = connected ? error : 'Connection lost.'
      const key = inMatch ? JSON.stringify([alert, room?.phase, room?.match, room?.ready, room?.scores]) : ''
      if (key === drawn) return
      drawn = key
      if (!inMatch || !room) status.replaceChildren()
      else if (alert) status.replaceChildren(el('span', 'bar-alert', alert))
      else status.replaceChildren(...(room.phase === 'loading' ? loading(room) : scores(room, selfId)))
    },
  }
}

function loading(room: Room): Node[] {
  const players = room.match?.players ?? room.players
  const waiting = players.filter((player) => !room.ready.includes(player.id))
  const pips = el('span', 'pips')
  pips.setAttribute('aria-hidden', 'true')
  for (const player of players) pips.append(el('i', waiting.includes(player) ? '' : 'on'))
  const label = waiting.length ? `Waiting for ${waiting.map((player) => player.name).join(', ')}` : 'Starting'
  return [pips, el('span', 'bar-text', label)]
}

function scores(room: Room, selfId: string): Node[] {
  const players = room.match?.players ?? room.players
  if ((room.match?.mode ?? room.mode) === 'teams') {
    return SIDES.map(({ team, label }) =>
      el('span', `bar-score ${team}`, el('i', 'glyph'), label, el('b', '', String(sideTotal(players, room.scores, team)))),
    )
  }
  return byScore(players, room.scores).map((player) =>
    el('span', player.id === selfId ? 'bar-score self' : 'bar-score', el('span', 'bar-name', player.name), el('b', '', String(room.scores[player.id] ?? 0))),
  )
}
