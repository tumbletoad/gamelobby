import { useLayoutEffect, useRef } from 'preact/hooks'
import { placeIn, shownIn } from '../documents'
import { focusGame } from '../frame'
import { serverName } from '../../shared/directory'
import { playsIn, type Lobby, type State } from '../lobby'
import { themeOf } from '../profile'
import { followScale } from '../scale'
import { Documents, useRoom, type Turn } from './documents'
import { Games } from './games'
import { covering, GuidePanel, GuideWindow } from './guide'
import { History } from './history'
import { MatchBar } from './match'
import { Party } from './party'
import { Preferences } from './preferences'
import { ServerList } from './servers'
import { readOnly } from './reading'
import { Shell } from './shell'
import { Invited, Start } from './start'

const toStart = () => (document.querySelector<HTMLElement>('[data-start]') ?? document.querySelector('h1'))?.focus({ preventScroll: true })
/** To the first of these that still takes the keyboard. */
function back(...ways: (Element | null)[]) {
  for (const way of ways) {
    if (!(way instanceof HTMLElement) || way === document.body) continue
    way.focus({ preventScroll: true })
    if (document.activeElement === way) return
  }
  toStart()
}

export function App({ lobby, state }: { lobby: Lobby; state: State }) {
  const { room, page, profile, guest, waiting, invited, rounds, guide, documents, held, interrupted, link, selfId } = state
  const inMatch = playsIn(room, selfId), watching = inMatch && room.spectators.includes(selfId)
  const inviting = !room && (!!guest || page === 'party' && !!invited)
  // Without a party its page has other faces: a start, an invitation and a link that was used.
  const shown = inMatch ? 'match' : page !== 'party' || room ? page : guest ? `guest ${guest.used}` : inviting ? 'invited' : 'start'
  const company = room && (room.publicServer ? serverName(room.publicServer.id) : `Party of ${room.players.length}`)

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = themeOf(profile)
  }, [profile.theme])
  useLayoutEffect(() => followScale(window, profile.scale, lobby.setBar), [profile.scale])
  const size = useRoom(profile.scale)
  // A game and its guide belong to the lobby. Beside a round there is only the guide, in a panel of its own.
  const tab = !inMatch && documents.open ? shownIn(documents) : undefined
  const at = tab && placeIn(profile.documents?.place ?? 'window', size), covers = !!at && at !== 'side'
  useLayoutEffect(() => {
    document.title = inMatch ? `${watching ? 'Watching' : 'Playing'} · GameLobby` : company ? `${company} · GameLobby` : 'GameLobby'
  }, [inMatch, watching, company])
  // What had the keyboard before, and what was open last.
  const before = useRef(shown), turn = useRef<Turn>({ opener: null, asked: 0 }), last = useRef(tab)
  if (tab) last.current = tab
  const requests = useRef(documents.asked), together = requests.current !== documents.asked
  useLayoutEffect(() => { requests.current = documents.asked }, [documents.asked])
  // A new page starts at its heading, for the eye and for a screen reader.
  useLayoutEffect(() => {
    // What lies over the last page makes way for the next one. What the player opens together with that page stays.
    if (covers && before.current !== shown && !together) {
      last.current = undefined
      lobby.hideDocuments()
    }
    before.current = shown
    // Whoever reads goes on reading, and Escape still closes it.
    if (!document.activeElement?.closest('.rail, .guide-panel, .documents')) toStart()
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
  const asked = inMatch && (interrupted || held), counting = !inMatch && link === 'online' && room !== null && room.hostId === selfId && room.advanceAt !== undefined, toQuestion = useRef(false)
  useLayoutEffect(() => {
    if (!asked) return
    const panel = document.querySelector('.guide-panel')
    if (!panel) return
    function makeWay() {
      if (!covering()) return
      toQuestion.current = true
      lobby.closeGuide()
    }
    makeWay()
    // The panel gets another width the moment it starts to cover the page, whether the window or the scale changed.
    const watch = new ResizeObserver(makeWay)
    watch.observe(panel)
    return () => watch.disconnect()
  }, [asked, inMatch && reading])
  const opened = useRef(documents.asked)
  useLayoutEffect(() => {
    // What the host opens while it counts has the seconds and Stop above it.
    const fresh = opened.current !== documents.asked
    opened.current = documents.asked
    if (!counting || !covers || fresh) return
    toQuestion.current = true
    lobby.hideDocuments()
  }, [counting, covers])

  useLayoutEffect(() => {
    if (reading) {
      opener.current = document.activeElement
      // A round that begins takes the guide along, also for someone who was busy beside it.
      const panel = document.querySelector<HTMLElement>('.guide-panel')
      if (!readOnly() && !panel?.contains(document.activeElement)) panel?.focus()
      return
    }
    if (toQuestion.current && inMatch) return question()
    // The keys belong to a running game, whether the player closed the guide or the start of play did.
    // Firefox needs the key that closed it to be over.
    if (opener.current && inMatch && room.phase === 'playing') return void setTimeout(focusGame)
    if (opener.current && document.activeElement === document.body) back(opener.current, document.querySelector('.to-guide'))
  }, [reading])
  useLayoutEffect(() => {
    if (tab || inMatch) return
    const { opener } = turn.current, was = last.current
    turn.current.opener = null
    last.current = undefined
    if (toQuestion.current) return question()
    if (document.activeElement !== document.body) return
    if (!was) return toStart()
    // The card can be gone as well, with the last file of its game. Then the one that took its place is next.
    const ways = [...was.kind === 'guide' ? ['.to-guide'] : [], `[data-game="${CSS.escape(was.id)}"] :is(h2, h3) button`, '.library .game h3 button, .library .empty button', '.library .tabs [aria-current]']
    back(opener, ...ways.map(way => document.querySelector(`.content :is(${way})`)))
    const at = document.activeElement
    if (at?.matches(':focus-visible:not(h1)')) at.scrollIntoView({ block: 'nearest' })
  }, [!tab])
  /** The question itself and not its button, so a key meant for the guide starts nothing. */
  function question() {
    toQuestion.current = false
    const question = document.querySelector<HTMLElement>('.loading .notice') ?? document.querySelector('h1')
    if (question) question.tabIndex = -1
    question?.focus()
  }

  return (
    <>
      {inMatch ? <MatchBar lobby={lobby} state={state} room={room} match={room.match} /> : (
        <Shell lobby={lobby} state={state} behind={at === 'window'} onLeave={covers ? lobby.hideDocuments : undefined}>
          {page === 'settings' ? <Preferences lobby={lobby} state={state} />
            : page === 'history' ? <History lobby={lobby} state={state} />
            : page === 'servers' ? <ServerList lobby={lobby} state={state} />
            : inviting ? <Invited lobby={lobby} state={state} />
            : page === 'party' ? room ? <Party lobby={lobby} state={state} room={room} /> : <Start lobby={lobby} state={state} />
            : <Games lobby={lobby} state={state} />}
        </Shell>
      )}
      {tab && at && <Documents lobby={lobby} state={state} shown={tab} at={at} room={size} turn={turn} />}
      {guide && (guide.page ? <GuideWindow lobby={lobby} state={state} guide={guide} page={guide.page} /> : inMatch && <GuidePanel lobby={lobby} state={state} guide={guide} />)}
    </>
  )
}
