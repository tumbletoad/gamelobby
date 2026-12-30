import type { Controls, View } from '../interface'
import type { Mode, Player, Room } from '../../shared/protocol'
import { button, el, setText } from './dom'
import { SIDES, byScore, sideTotal, type Side } from './standings'

const SEATS = 8
const MODES: readonly [Mode, string][] = [
  ['ffa', 'Free for all'],
  ['teams', 'Teams'],
]

/** The room between rounds: who is here, how you play, and the way in. Results reuse the same seats. */
export function createParty(controls: Controls) {
  const columns = SIDES.map(({ team }) => createColumn(() => controls.send({ type: 'team', team })))
  const mode = createMode((value) => controls.send({ type: 'mode', mode: value }))
  const invite = createInvite()
  const launch = button('Launch', 'primary launch', () => controls.send({ type: 'launch' }))
  const back = button('Return to room', 'secondary', () => controls.send({ type: 'return' }))
  const hint = el('p', 'hint')
  hint.setAttribute('role', 'status')

  const element = el(
    'div',
    'party',
    el('div', 'roster', ...columns.map((column) => column.element)),
    el('div', 'side', mode.element, invite.element, el('div', 'actions', launch, back, hint)),
  )

  return {
    element,
    update(view: View, room: Room) {
      const results = room.phase === 'results'
      const isHost = room.hostId === view.selfId
      const shownMode = (results && room.match?.mode) || room.mode
      const players = results && room.match ? byScore(room.match.players, room.scores) : room.players

      const joinFocused = columns.some((column) => document.activeElement === column.join)

      columns.forEach((column, index) => {
        const { team, label } = SIDES[index]!
        const teams = shownMode === 'teams'
        const seated = teams
          ? players.filter((player) => (player.team ?? 'red') === team)
          : players.slice(index * (SEATS / 2), (index + 1) * (SEATS / 2))
        column.update({
          team: teams ? team : null,
          title: teams ? label : index === 0 ? (results ? 'Standings' : 'Players') : '',
          tally: teams
            ? String(results ? sideTotal(players, room.scores, team) : seated.length)
            : index === 0 && !results ? `${players.length} of ${SEATS}` : '',
          canJoin: teams && !results && view.connected && players.some((player) => player.id === view.selfId && player.team !== team),
          firstSeat: teams ? 1 : index * (SEATS / 2) + 1,
          seated,
          room,
          selfId: view.selfId,
          results,
        })
      })
      // Switching sides swaps which Join button exists. Keep a keyboard user on the one that is left.
      if (joinFocused && columns.every((column) => document.activeElement !== column.join)) {
        columns.find((column) => !column.join.hidden)?.join.focus({ preventScroll: true })
      }

      mode.element.hidden = invite.element.hidden = results
      mode.update(room.mode, isHost && view.connected)
      invite.update(view.inviteUrl)

      const blocker = launchBlocker(view, room)
      launch.hidden = !isHost
      launch.disabled = !view.connected || blocker !== ''
      setText(launch, results ? 'Rematch' : 'Launch')
      back.hidden = !isHost || !results
      back.disabled = !view.connected
      const host = room.players.find((player) => player.id === room.hostId)
      setText(hint, isHost ? blocker : `Waiting for ${host?.name ?? 'the host'} to ${results ? 'call a rematch' : 'launch'}.`)
    },
  }
}

function launchBlocker({ arenaAvailable }: View, { players, mode }: Room): string {
  if (!arenaAvailable) return 'Arena is not available on this server.'
  if (players.length < 2) return 'You need at least two players.'
  if (mode === 'teams' && !SIDES.every(({ team }) => players.some((player) => player.team === team))) return 'Each side needs a player.'
  return ''
}

interface ColumnState {
  team: Side | null
  title: string
  tally: string
  canJoin: boolean
  firstSeat: number
  seated: Player[]
  room: Room
  selfId: string
  results: boolean
}

function createColumn(onJoin: () => void) {
  const title = el('h2')
  const tally = el('span', 'tally')
  const join = button('Join', 'secondary join', onJoin)
  const list = el('ol')
  const rows = Array.from({ length: SEATS }, () => {
    const seat = el('span', 'seat')
    const name = el('span', 'name')
    const tag = el('span', 'tag')
    const score = el('span', 'score')
    const row = el('li', '', seat, name, tag, score)
    list.append(row)
    return { row, seat, name, tag, score }
  })
  const element = el('section', 'column', el('header', '', el('i', 'glyph'), title, join, tally), list)

  return {
    element,
    join,
    update({ team, title: heading, tally: count, canJoin, firstSeat, seated, room, selfId, results }: ColumnState) {
      element.className = `column ${team ?? 'solo'}`
      element.hidden = results && !team && !seated.length
      setText(title, heading)
      title.hidden = !heading
      setText(tally, count)
      join.hidden = !canJoin
      join.setAttribute('aria-label', `Join ${heading}`)
      const length = results ? seated.length : Math.max(SEATS / 2, seated.length)
      rows.forEach(({ row, seat, name, tag, score }, index) => {
        const player = seated[index]
        row.hidden = index >= length
        const gone = !!player && !room.players.some((present) => present.id === player.id)
        row.className = [player ? '' : 'open', player?.id === selfId ? 'self' : '', gone ? 'gone' : ''].join(' ').trim()
        row.ariaHidden = player ? null : 'true'
        setText(seat, String(firstSeat + index))
        setText(name, player?.name ?? '')
        const tags = [player?.id === selfId ? 'you' : '', player && player.id === room.hostId ? 'host' : '', gone ? 'left' : '']
        setText(tag, tags.filter(Boolean).join(', '))
        setText(score, player && results ? String(room.scores[player.id] ?? 0) : '')
      })
    },
  }
}

function createMode(onChange: (mode: Mode) => void) {
  const options = MODES.map(([value, label]) => {
    const input = el('input')
    input.type = 'radio'
    input.name = 'mode'
    input.value = value
    input.addEventListener('change', () => onChange(value))
    return { value, input, element: el('label', '', input, el('span', '', label)) }
  })
  const element = el('fieldset', 'mode', el('legend', 'label', 'Mode'), el('div', 'segments', ...options.map((option) => option.element)))
  return {
    element,
    update(mode: Mode, editable: boolean) {
      element.disabled = !editable
      for (const { value, input } of options) input.checked = value === mode
    },
  }
}

function createInvite() {
  const url = el('input', 'field')
  url.id = 'invite-url'
  url.readOnly = true
  url.addEventListener('focus', () => url.select())
  const local = /^(localhost|127\..*|\[::1\])$/i.test(location.hostname)
  const label = el('label', 'label', local ? 'Invite link · this computer only' : 'Invite link')
  label.htmlFor = url.id
  let reset = 0
  const copy = button('Copy', 'secondary copy', async () => {
    const copied = await copyFrom(url)
    if (copied) copy.focus({ preventScroll: true })
    // The link stays selected when the browser refuses, so the keyboard still works.
    setText(copy, copied ? 'Copied' : 'Link selected')
    clearTimeout(reset)
    reset = window.setTimeout(() => setText(copy, 'Copy'), 2500)
  })
  copy.setAttribute('aria-live', 'polite')
  const element = el('div', 'invite', label, el('div', 'invite-row', url, copy))
  return {
    element,
    update(value: string) {
      if (url.value !== value) url.value = value
      copy.disabled = !value
    },
  }
}

/** Plain HTTP on a LAN has no clipboard API, so fall back to copying the selected field. */
async function copyFrom(field: HTMLInputElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(field.value)
    return true
  } catch {
    field.focus({ preventScroll: true })
    field.select()
    return document.execCommand('copy')
  }
}
