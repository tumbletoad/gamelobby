import './styles.css'
import type { Controls, View } from '../interface'
import { scene } from './art/scene'
import { wordmark } from './art/wordmark'
import { createBar } from './bar'
import { artwork, button, el, setText } from './dom'
import { createEntry } from './entry'
import { createParty } from './party'
import { verdict } from './standings'

type Screen = 'entry' | 'room' | 'results' | 'match'

function screenOf({ room }: View): Screen {
  if (!room) return 'entry'
  if (room.phase === 'loading' || room.phase === 'playing') return 'match'
  return room.phase === 'results' ? 'results' : 'room'
}

export function createUI(root: HTMLElement, controls: Controls): (view: View) => void {
  const bar = createBar(controls)
  const entry = createEntry(controls)
  const party = createParty(controls)

  const result = el('p', 'verdict')
  const title = el('h1', 'title', artwork(wordmark))
  title.tabIndex = -1

  const message = el('p')
  message.setAttribute('role', 'alert')
  const reconnect = button('Reconnect', 'secondary', () => controls.reconnect())
  const notice = el('div', 'notice', message, reconnect)

  const stage = el(
    'main',
    'stage',
    el('div', 'vista', artwork(scene()), el('div', 'headline', title, result)),
    el('div', 'deck', notice, entry.element, party.element),
  )
  const shell = el('div', 'gl', bar.element, stage)
  root.replaceChildren(shell)

  let current: Screen | null = null

  return (view) => {
    const screen = screenOf(view)
    const { room } = view

    bar.update(view, screen === 'match')
    entry.update(view)
    if (room && screen !== 'match') party.update(view, room)

    const text = view.error || (view.connected ? (screen === 'room' && room?.note) || '' : 'Not connected.')
    setText(message, text)
    notice.className = view.error ? 'notice error' : view.connected ? 'notice' : 'notice connecting'
    notice.hidden = !text
    reconnect.hidden = view.connected
    setText(result, room && screen === 'results' ? verdict(room) : '')

    if (screen === current) return
    current = screen
    shell.dataset.screen = screen
    // The platform's iframe owns everything below the bar during a match.
    stage.hidden = screen === 'match'
    entry.element.hidden = screen !== 'entry'
    party.element.hidden = screen !== 'room' && screen !== 'results'
    if (screen === 'entry') entry.focus()
    else if (screen !== 'match') title.focus({ preventScroll: true })
  }
}
