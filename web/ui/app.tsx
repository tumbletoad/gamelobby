import { useLayoutEffect, useRef } from 'preact/hooks'
import { focusGame } from '../frame'
import { serverName } from '../../shared/directory'
import type { Lobby, State } from '../lobby'
import { Games } from './games'
import { covering, GuidePanel, GuideWindow } from './guide'
import { History } from './history'
import { MatchBar } from './match'
import { Party } from './party'
import { Preferences } from './preferences'
import { ServerList } from './servers'
import { Shell } from './shell'
import { Invited, Start } from './start'

export function App({ lobby, state }: { lobby: Lobby; state: State }) {
  const { room, page, profile, guest, waiting, invited, rounds, guide, held, interrupted, link, selfId } = state
  const watching = !!room?.spectators.includes(selfId)
  const inMatch = !!room?.match && room.phase !== 'lobby' && (watching || room.seats.includes(selfId))
  const inviting = !room && (!!guest || page === 'party' && !!invited)
  // Without a party its page has other faces: a start, an invitation and a link that was used.
  const shown = inMatch ? 'match' : page !== 'party' || room ? page : guest ? `guest ${guest.used}` : inviting ? 'invited' : 'start'
  const company = room && (room.publicServer ? serverName(room.publicServer.id) : `Party of ${room.players.length}`)

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = profile.theme
  }, [profile.theme])
  useLayoutEffect(() => {
    document.title = inMatch ? `${watching ? 'Watching' : 'Playing'} · GameLobby` : company ? `${company} · GameLobby` : 'GameLobby'
  }, [inMatch, watching, company])
  // A new page starts at its heading, for the eye and for a screen reader.
  useLayoutEffect(() => {
    // Whoever reads the guide goes on reading, and Escape still closes it.
    if (!document.activeElement?.closest('.rail, .guide-panel')) {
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
  }, [waiting, !!invited, room?.code, room?.phase, !!room?.gameId, !!room?.proposal, !!state.going, room?.advanceAt === undefined, page === 'history' && !rounds.length])

  const reading = !!guide && !guide.page, opener = useRef<Element | null>(null)
  // What the player has to do comes before what they read. Where the guide covers the question it makes way. In a round a player can open it again.
  const asked = inMatch ? interrupted || held : link === 'online' && room !== null && room.hostId === selfId && room.advanceAt !== undefined, toQuestion = useRef(false)
  useLayoutEffect(() => {
    if (!asked) return
    const narrow = covering()
    function makeWay() {
      if (!narrow.matches || !document.querySelector('.guide-panel')) return
      toQuestion.current = true
      lobby.closeGuide()
    }
    makeWay()
    narrow.addEventListener('change', makeWay)
    return () => narrow.removeEventListener('change', makeWay)
  }, [asked, !inMatch && reading])

  useLayoutEffect(() => {
    if (reading) {
      opener.current = document.activeElement
      return document.querySelector<HTMLElement>('.guide-panel')?.focus()
    }
    if (toQuestion.current) {
      toQuestion.current = false
      // The question itself and not its button, so a key meant for the guide starts nothing.
      const question = document.querySelector<HTMLElement>('.loading .notice') ?? document.querySelector('h1')
      if (question) question.tabIndex = -1
      return question?.focus()
    }
    // The keys belong to a running game, whether the player closed the guide or the start of play did.
    // Firefox needs the key that closed it to be over.
    if (opener.current && inMatch && room.phase === 'playing') return void setTimeout(focusGame)
    if (!opener.current || document.activeElement !== document.body) return
    const back = opener.current.isConnected && opener.current !== document.body ? opener.current : document.querySelector('.to-guide') ?? document.querySelector('h1')
    if (back instanceof HTMLElement) back.focus({ preventScroll: true })
  }, [reading])

  return (
    <>
      {inMatch ? <MatchBar lobby={lobby} state={state} room={room} match={room.match!} /> : (
        <Shell lobby={lobby} state={state}>
          {page === 'settings' ? <Preferences lobby={lobby} state={state} />
            : page === 'history' ? <History lobby={lobby} state={state} />
            : page === 'servers' ? <ServerList lobby={lobby} state={state} />
            : inviting ? <Invited lobby={lobby} state={state} />
            : page === 'party' ? room ? <Party lobby={lobby} state={state} room={room} /> : <Start lobby={lobby} state={state} />
            : <Games lobby={lobby} state={state} />}
        </Shell>
      )}
      {guide && (guide.page ? <GuideWindow lobby={lobby} state={state} guide={guide} page={guide.page} /> : <GuidePanel lobby={lobby} state={state} guide={guide} />)}
    </>
  )
}
