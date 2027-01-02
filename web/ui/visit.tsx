import { useLayoutEffect, useRef } from 'preact/hooks'
import { serverName } from '../../shared/directory'
import type { Room } from '../../shared/protocol'
import type { Proposal, ProposalAnswer } from '../../shared/proposal'
import type { Lobby, State } from '../lobby'
import { findGame } from '../rules'
import { names, visitCrowd, visitNeeds } from '../servers'
import { Confirm } from './confirm'
import { Button, clickOnce, Segments } from './controls'
import { Icon } from './icons'
import { Avatar, standing } from './members'
import { ServerFacts } from './servers'

const choices = { play: 'Play', watch: 'Watch', pass: 'Not this time' } satisfies Record<ProposalAnswer['choice'], string>

/** For whoever comes from the banner on another page or over a guide. */
export const focusVisit = () => queueMicrotask(() => {
  const title = document.getElementById('visit-title')
  title?.focus({ preventScroll: true })
  // The page below a guide stays where it was scrolled. All of the question comes into view, or else its beginning.
  title?.closest('.visit')?.scrollIntoView({ block: 'nearest' })
  title?.scrollIntoView({ block: 'nearest' })
})

/** A server the leader wants to visit with the whole party. Everyone answers for themselves, and the leader takes them over together. */
export function Visit({ lobby, state, room, proposal }: { lobby: Lobby; state: State; room: Room; proposal: Proposal }) {
  const { catalog, selfId } = state, { id, server, answers } = proposal, online = state.link === 'online'
  const leads = room.hostId === selfId, leader = room.players.find(player => player.id === room.hostId)?.name
  const own = answers[selfId], needs = visitNeeds(room, proposal, selfId)
  const stranded = state.stranded === id && own && own.choice !== 'pass' && own.choice
  const ways = (['play', 'watch', 'pass'] as const).filter(way => way !== 'watch' || findGame(catalog, server.gameId)?.spectators)
  return (
    <section class="visit" aria-labelledby="visit-title">
      <header><h2 id="visit-title" tabIndex={-1}>{leads ? 'Visit this server together' : `${leader} wants to visit a server`}</h2></header>
      <div class="server"><div class="line"><ServerFacts server={server} catalog={catalog} named /></div></div>
      <div class="row">
        <Segments name="visit" legend="Your answer" value={own?.choice ?? ''} options={ways.map(value => ({ value, label: choices[value] }))}
          onChange={choice => choice && lobby.answer(id, choice)} />
        <p role="status">{[needs, visitCrowd(room, proposal)].filter(Boolean).join(' ') || (leads ? 'Everyone is ready.'
          : own?.choice === 'pass' ? 'You’ll stay in the party while the others visit.' : `${leader} can take you over.`)}</p>
        {(leads || stranded) && <div class="acts">
          {stranded && <Button disabled={!online} onClick={event => {
            // This button goes away. The answer it repeats is where the keyboard belongs then.
            (event.currentTarget as Element).closest('.visit')?.querySelector<HTMLInputElement>('input:checked')?.focus({ preventScroll: true })
            lobby.answer(id, stranded)
          }}>Try again</Button>}
          {leads && <Button id="cancel-proposal" kind="quiet" disabled={!online} onClick={clickOnce(() => lobby.send({ type: 'cancel-proposal', id }))}>Cancel</Button>}
          {leads && <Button kind="primary" disabled={!online || !!needs} onClick={() => lobby.send({ type: 'confirm', id })}>Go together</Button>}
        </div>}
      </div>
    </section>
  )
}

/** On every page, because the player can look around meanwhile. The operator asks on a page of its own, so this app never sees a password. */
export function Going({ lobby, going: { server, access } }: { lobby: Lobby; going: NonNullable<State['going']> }) {
  const words = useRef<HTMLParagraphElement>(null), name = serverName(server.id)
  // The button that started this is off now.
  useLayoutEffect(() => {
    const at = document.activeElement
    if (!at || at === document.body || at.matches(':disabled')) words.current!.focus({ preventScroll: true })
  }, [])
  return (
    <div class="unsaved">
      <div class="notice">
        <Icon name={access ? server.password ? 'lock' : 'account' : 'servers'} />
        <p ref={words} role="status" tabIndex={-1}>{!access ? `Joining ${name}` : server.password ? `${name} asks for a password.` : `${name} asks you to sign in.`}</p>
        {access && <Button kind="primary" onClick={() => window.open(access, '_blank', 'noopener,noreferrer')}>{server.password ? 'Enter password' : 'Sign in'}</Button>}
        <Button kind="quiet" onClick={lobby.stay}>Cancel</Button>
      </div>
    </div>
  )
}

/** The friends this player came with, or left behind for a while. */
export function Companions({ lobby, home: { room, selfId, link } }: { lobby: Lobby; home: NonNullable<State['home']> }) {
  return (
    <section class="members" aria-labelledby="companions-title">
      <header><h2 id="companions-title">Your party</h2><span>{room.players.length}</span></header>
      {/* A long list scrolls by itself, so the keyboard has to get there. */}
      <ul tabIndex={room.players.length > 9 ? 0 : undefined}>{room.players.map(({ id, name }) => {
        const { tone, text } = standing(room, id), here = id === selfId || !!room.visiting?.members.includes(id)
        return (
          <li key={id} class={id === selfId ? 'self' : ''}>
            <Avatar id={id} name={name} tone={here ? 'here' : tone} />
            <span class="who"><span class="name" title={name}>{name}</span>{id === selfId && <span class="tags">you</span>}</span>
            <span class="state">{id === selfId ? '' : here ? 'Here' : text || 'In the party'}</span>
          </li>
        )
      })}</ul>
      {room.visiting && room.hostId === selfId && <div class="bring"><Confirm ask="Bring everyone back?" disabled={link !== 'online'} onConfirm={lobby.bringBack}>Bring everyone back</Confirm></div>}
    </section>
  )
}

/** What those who stayed behind see of the others. */
export function Away({ lobby, state, room, visiting: { server, members } }: { lobby: Lobby; state: State; room: Room; visiting: NonNullable<Room['visiting']> }) {
  const gone = room.players.filter(player => members.includes(player.id))
  return (
    <section class="visit" aria-labelledby="visit-title">
      <header><h2 id="visit-title">{`${names(gone.map(({ name }) => name))} ${gone.length === 1 ? 'is' : 'are'} on a server`}</h2></header>
      <div class="server"><div class="line"><ServerFacts server={server} catalog={state.catalog} past named /></div></div>
      <div class="row">
        <p>The party stays together. Everyone comes back here.</p>
        {room.hostId === state.selfId && <div class="acts"><Confirm ask="Bring everyone back?" disabled={state.link !== 'online'} onConfirm={lobby.bringBack}>Bring everyone back</Confirm></div>}
      </div>
    </section>
  )
}

/** On every other page, because an invitation does not last long. */
export function VisitAsked({ room, stranded, onOpen }: { room: Room; stranded: boolean; onOpen: () => void }) {
  return (
    <div class="unsaved">
      <div class="notice">
        <Icon name="servers" />
        <p role="status">{stranded ? 'You are not on the server yet, and the party waits for you.' : `${room.players.find(({ id }) => id === room.hostId)?.name} wants to visit a server with the party.`}</p>
        <Button onClick={onOpen}>{stranded ? 'Open party' : 'Answer'}</Button>
      </div>
    </div>
  )
}
