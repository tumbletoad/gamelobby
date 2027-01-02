import { useLayoutEffect } from 'preact/hooks'
import type { Lobby, State } from '../lobby'
import { Games } from './games'
import { History } from './history'
import { MatchBar } from './match'
import { Party } from './party'
import { Preferences } from './preferences'
import { Shell } from './shell'
import { Invited, Start } from './start'

export function App({ lobby, state }: { lobby: Lobby; state: State }) {
  const { room, page, profile, guest, waiting, invited, rounds } = state
  const inMatch = !!room?.match && room.phase !== 'lobby'
  const inviting = !room && (!!guest || page === 'party' && !!invited)
  // Without a party its page has other faces: a start, an invitation and a link that was used.
  const shown = inMatch ? 'match' : page !== 'party' || room ? page : guest ? `guest ${guest.used}` : inviting ? 'invited' : 'start'

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = profile.theme
  }, [profile.theme])
  useLayoutEffect(() => {
    document.title = inMatch ? 'Playing · GameLobby' : room ? `Party of ${room.players.length} · GameLobby` : 'GameLobby'
  }, [inMatch, room?.players.length])
  // A new page starts at its heading, for the eye and for a screen reader.
  useLayoutEffect(() => {
    if (!document.activeElement?.closest('.rail')) {
      const start = document.querySelector<HTMLElement>('[data-start]') ?? document.querySelector('h1')
      start?.focus({ preventScroll: true })
    }
    // Which of the two scrolls depends on the height of the window.
    for (const node of document.querySelectorAll('.content, .scroll')) node.scrollTo(0, 0)
  }, [shown])
  // A control that goes away or switches off takes the keyboard with it.
  useLayoutEffect(() => {
    const at = document.activeElement
    if (!at || at === document.body || at.matches(':disabled')) document.querySelector('h1')?.focus({ preventScroll: true })
  }, [waiting, !!invited, page === 'history' && !rounds.length])

  if (inMatch) return <MatchBar lobby={lobby} state={state} room={room} match={room.match!} />
  return (
    <Shell lobby={lobby} state={state}>
      {page === 'settings' ? <Preferences lobby={lobby} state={state} />
        : page === 'history' ? <History lobby={lobby} state={state} />
        : inviting ? <Invited lobby={lobby} state={state} />
        : page === 'party' ? room ? <Party lobby={lobby} state={state} room={room} /> : <Start lobby={lobby} state={state} />
        : <Games lobby={lobby} state={state} />}
    </Shell>
  )
}
