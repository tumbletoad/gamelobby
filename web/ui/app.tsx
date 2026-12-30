import { useLayoutEffect } from 'preact/hooks'
import type { Lobby, State } from '../lobby'
import { Games } from './games'
import { History } from './history'
import { MatchBar } from './match'
import { Party } from './party'
import { Preferences } from './preferences'
import { Shell } from './shell'

export function App({ lobby, state }: { lobby: Lobby; state: State }) {
  const { room, page, profile, guest } = state
  const inMatch = !!room?.match && room.phase !== 'lobby'
  // For a friend with a one-use link the same page has two faces.
  const shown = inMatch ? 'match' : guest && !room && page === 'games' ? `guest ${guest.used}` : page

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
    document.querySelector('.scroll')?.scrollTo(0, 0)
  }, [shown])

  if (inMatch) return <MatchBar lobby={lobby} state={state} room={room} match={room.match!} />
  return (
    <Shell lobby={lobby} state={state}>
      {page === 'settings' ? <Preferences lobby={lobby} state={state} />
        : page === 'history' ? <History lobby={lobby} state={state} />
        : page === 'party' && room ? <Party lobby={lobby} state={state} room={room} />
        : <Games lobby={lobby} state={state} />}
    </Shell>
  )
}
