import { Fragment, type ComponentChildren } from 'preact'
import { useLayoutEffect } from 'preact/hooks'
import type { Lobby, Page, State } from '../lobby'
import { findGame } from '../rules'
import { AccountAside } from './account'
import { Button, Notice } from './controls'
import { Icon, type IconName } from './icons'
import { Crew } from './members'
import { Coming } from './queue'
import { focusVisit, Going, VisitAsked } from './visit'

/** Seats around one table, the last one yours. The same drawing as desktop/icon/icon.svg. */
export function Mark() {
  return (
    <svg class="mark" viewBox="0 0 16 16" aria-hidden="true">
      <rect width="16" height="16" rx="3.5" fill="#12694a" />
      <g fill="#eef1ef">
        <rect x="5" y="5" width="6" height="6" rx="1.5" /><rect x="5" y="2" width="6" height="2" rx="1" />
        <rect x="5" y="12" width="6" height="2" rx="1" /><rect x="2" y="5" width="2" height="6" rx="1" />
      </g>
      <rect x="12" y="5" width="2" height="6" rx="1" fill="#74cfa3" />
    </svg>
  )
}

export const pages: readonly { page: Page; label: string; icon: IconName }[] = [
  { page: 'games', label: 'Games', icon: 'games' },
  { page: 'servers', label: 'Servers', icon: 'servers' },
  { page: 'party', label: 'Party', icon: 'party' },
  { page: 'history', label: 'History', icon: 'history' },
  { page: 'settings', label: 'Settings', icon: 'settings' }
]

/** Where the tab of a game led to. Its place there is as the player left it. */
export function Return({ lobby, state: { origin, catalog } }: { lobby: Lobby; state: State }) {
  const game = origin && findGame(catalog, origin.gameId)
  return game ? <Button kind="quiet" icon="games" class="return" onClick={lobby.returnToTab}>Back to {game.name}</Button> : null
}

/** The round that comes, or why it does not. */
const isComing = ({ room, link, counted }: State) => link === 'online' && !!room && (room.advanceAt !== undefined || !!counted && !!room.note)

/** Behind a window nothing answers. `onLeave` hears a press on the rail, which also leads back to the page it is on. */
export function Shell({ lobby, state, behind, onLeave, children }: { lobby: Lobby; state: State; behind?: boolean; onLeave?: () => void; children: ComponentChildren }) {
  const { room, page } = state, visiting = !!room?.publicServer
  return (
    <div class="shell" inert={behind}>
      <header class="titlebar"><Mark /><span>GameLobby</span></header>
      <nav class="rail" aria-label="Main">
        {pages.map(item => (!state.guest || room || item.page !== 'games') && (state.servers && state.catalog.games.length || item.page !== 'servers') && (
          <Fragment key={item.page}>
          {item.page === 'settings' && room && <Crew lobby={lobby} room={state.home?.room ?? room} />}
          <button type="button" class={item.page} aria-current={page === item.page ? 'page' : undefined}
            onClick={() => { onLeave?.(); item.page === 'servers' ? lobby.showServers() : lobby.show(item.page) }}>
            <Icon name={item.icon} /><span>{visiting && item.page === 'party' ? 'Joined' : item.label}</span>
            {item.page === 'party' && room && <b aria-label={`${room.players.length} ${visiting ? 'on this server' : 'in party'}`}>{room.players.length}</b>}
          </button>
          </Fragment>
        ))}
      </nav>
      <main class="content">
        <News lobby={lobby} state={state} elsewhere={page !== 'party'} />
        {children}
      </main>
      <Status state={state} />
    </div>
  )
}

/** What cannot wait until the player looks at the right page. The party page says part of it itself, unless something covers that page. */
export function News({ lobby, state, elsewhere, onLeave }: { lobby: Lobby; state: State; elsewhere: boolean; onLeave?: () => void }) {
  const { room, selfId, page, section, account, unsaved, stranded, going } = state, plan = room?.proposal, answered = !!plan?.answers[selfId]
  return (
    <>
      {unsaved && <Unsaved lobby={lobby} />}
      {account?.aside && (onLeave || page !== 'settings' || section !== 'account') && <AccountAside lobby={lobby} aside={account.aside} onLeave={onLeave} />}
      {elsewhere && isComing(state) && <Coming lobby={lobby} state={state} room={room!} />}
      {elsewhere && plan && (!answered || stranded === plan.id) && <VisitAsked room={room} stranded={answered} onOpen={() => { onLeave?.(); lobby.show('party'); focusVisit() }} />}
      {going && (going.access || !plan) && <Going lobby={lobby} going={going} />}
    </>
  )
}

/** Stays until the player has seen it, on any page and beside a game. */
export function Unsaved({ lobby }: { lobby: Lobby }) {
  // It takes room from the page. What has the keyboard stays in view.
  useLayoutEffect(() => document.querySelector(':focus-visible:not(h1)')?.scrollIntoView({ block: 'nearest' }), [])
  return (
    <div class="unsaved">
      <Notice text="Nothing can be saved. Closing GameLobby discards changes." onClose={lobby.dismissUnsaved} />
    </div>
  )
}

function Status({ state: { link, waiting, room, selfId, hosting, sharing, internet } }: { state: State }) {
  const open = [sharing?.on && 'your network', internet?.state === 'on' && 'the internet'].filter(Boolean).join(' and ')
  const connection = {
    offline: 'Not in a party',
    connecting: waiting ? 'Waiting to join' : 'Connecting',
    reconnecting: 'Connection lost. Trying again',
    online: !hosting ? 'Connected' : open ? `Hosting on this computer, open to ${open}` : 'Hosting on this computer'
  }[link]
  const ping = room?.ping[selfId]
  return (
    <footer class="status">
      <span class={`link ${link}`} role="status">{connection}</span>
      {link === 'online' && ping != null && <span class="delay">{Math.round(ping)} ms</span>}
    </footer>
  )
}

export function Stopped({ reason }: { reason: string }) {
  return (
    <main class="stopped">
      <Mark />
      <h1>GameLobby cannot start</h1>
      <p>{reason}</p>
      <Button kind="primary" onClick={() => location.reload()}>Try again</Button>
    </main>
  )
}
