import { Fragment, type ComponentChildren } from 'preact'
import { useLayoutEffect } from 'preact/hooks'
import type { Lobby, Page, State } from '../lobby'
import { Button, Notice } from './controls'
import { Icon, type IconName } from './icons'
import { Crew } from './members'
import { Coming } from './queue'
import { Going, VisitAsked } from './visit'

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

const pages: readonly { page: Page; label: string; icon: IconName }[] = [
  { page: 'games', label: 'Games', icon: 'games' },
  { page: 'servers', label: 'Servers', icon: 'servers' },
  { page: 'party', label: 'Party', icon: 'party' },
  { page: 'history', label: 'History', icon: 'history' },
  { page: 'settings', label: 'Settings', icon: 'settings' }
]

export function Shell({ lobby, state, children }: { lobby: Lobby; state: State; children: ComponentChildren }) {
  const { room, page, unsaved, counted } = state, visiting = !!room?.publicServer
  return (
    <div class="shell">
      <header class="titlebar"><Mark /><span>GameLobby</span></header>
      <nav class="rail" aria-label="Main">
        {pages.map(item => (!state.guest || room || item.page !== 'games') && (state.servers && state.catalog.games.length || item.page !== 'servers') && (
          <Fragment key={item.page}>
          {item.page === 'settings' && room && <Crew lobby={lobby} room={state.home?.room ?? room} />}
          <button type="button" class={item.page} aria-current={page === item.page ? 'page' : undefined}
            onClick={() => item.page === 'servers' ? lobby.showServers() : lobby.show(item.page)}>
            <Icon name={item.icon} /><span>{visiting && item.page === 'party' ? 'This server' : item.label}</span>
            {item.page === 'party' && room && <b aria-label={`${room.players.length} ${visiting ? 'on this server' : 'in party'}`}>{room.players.length}</b>}
          </button>
          </Fragment>
        ))}
      </nav>
      <main class="content">
        {unsaved && <Unsaved lobby={lobby} />}
        {page !== 'party' && state.link === 'online' && room && (room.advanceAt !== undefined || counted && room.note) && <Coming lobby={lobby} state={state} room={room} />}
        {page !== 'party' && room?.proposal && (!room.proposal.answers[state.selfId] || state.stranded === room.proposal.id) && <VisitAsked lobby={lobby} room={room} stranded={!!room.proposal.answers[state.selfId]} />}
        {state.going && (state.going.access || !room?.proposal) && <Going lobby={lobby} going={state.going} />}
        {children}
      </main>
      <Status state={state} />
    </div>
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
