import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { validName } from '../../shared/protocol'
import { otherBuild, type Lobby, type State } from '../lobby'
import { inputCaution } from '../rules'
import { Button, nameField, Notice } from './controls'
import { disclosure } from './internet'

/** What a friend who came during a round can do meanwhile. */
function RoundRuns({ lobby, state: { waiting }, children }: { lobby: Lobby; state: State; children?: ComponentChildren }) {
  const message = waiting === 'unwatchable' ? 'Nobody can watch this game. We’ll try again when the round ends.'
    : waiting === 'watching' ? 'Opening the spectator view…' : 'A round is in progress. We’ll try again when it ends.'
  return waiting && (
    <Notice text={message} mistake={false}>
      {(waiting === true || waiting === 'joining') && <Button keepFocus disabled={waiting === 'joining'} onClick={lobby.watchRound}>Watch</Button>}
      {children}
    </Notice>
  )
}

/** The name field, and an action that waits until it holds a name. */
export function useName(lobby: Lobby, state: State) {
  const { profile, guest, invited, room } = state
  const [nameless, setNameless] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  function named(action: () => void) {
    const missing = !validName(profile.name.trim())
    setNameless(missing)
    if (missing) field.current?.focus()
    else action()
  }
  const entry = (
    <div class="entry">
      <label for="player-name">Your name</label>
      <input id="player-name" ref={field} data-start={invited || guest || !profile.name ? true : undefined}
        defaultValue={profile.name} aria-invalid={nameless} aria-describedby={[nameless && 'name-missing', guest && !room && 'guest-notice'].filter(Boolean).join(' ') || undefined}
        {...nameField(name => { setNameless(false); lobby.remember({ name }) })} />
      {nameless && <p id="name-missing" class="mistake">Choose a name first.</p>}
    </div>
  )
  return { entry, named, field }
}

/** The Party page of somebody who is in no party. */
export function Start({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, problem, link, pasted, elsewhere } = state
  const { entry, named } = useName(lobby, state)
  const invitation = useRef<HTMLInputElement>(null)
  const busy = link === 'connecting' || link === 'reconnecting'
  async function openInvite() {
    if (await lobby.openInvite()) return
    invitation.current?.focus()
    invitation.current?.select()
  }
  return (
    <div class="scroll"><div class="page start">
      <h1 tabIndex={-1}>Party</h1>
      {problem && <Notice text={problem} onClose={lobby.dismiss}>
        {elsewhere && problem === otherBuild(elsewhere) && <Button onClick={() => void openInvite()}>Open in browser</Button>}
      </Notice>}
      <RoundRuns lobby={lobby} state={state}><Button onClick={() => { lobby.withdraw(); invitation.current?.focus() }}>Stop waiting</Button></RoundRuns>
      {entry}
      <div class="ways">
        <section aria-labelledby="start-title">
          <h2 id="start-title">Start your own</h2>
          <p class="note">Invite friends first and pick a game together.</p>
          <Button kind="primary" icon="party" disabled={busy || !games.length} onClick={() => named(() => lobby.create())}>Create party</Button>
        </section>
        <form onSubmit={event => { event.preventDefault(); named(() => void lobby.join(pasted)) }}>
          <h2><label for="invitation">Join a friend</label></h2>
          <p class="note">Paste the invitation they sent you.</p>
          <div class="row">
            <input id="invitation" ref={invitation} class="field" autocomplete="off" spellcheck={false} placeholder="Invitation link"
              value={pasted} onInput={event => lobby.paste(event.currentTarget.value)} />
            <Button disabled={busy || !pasted.trim()}>Join</Button>
          </div>
        </form>
      </div>
    </div></div>
  )
}

/** What a friend with an invitation sees first. */
export function Invited({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, problem, link, invited, waiting, guest } = state
  const { entry, named, field } = useName(lobby, state)
  const busy = link === 'connecting' || link === 'reconnecting'
  // Which game the party plays shows after joining, unless there is only one.
  const caution = games.length === 1 ? inputCaution(games[0]) : ''
  if (guest?.used) return (
    <div class="scroll"><div class="page invited">
      <h1 tabIndex={-1}>Ask for a new link</h1>
      {problem && <Notice text={problem} />}
      <p class="lead">A link over the internet works for one visit. Your friend can make another one.</p>
    </div></div>
  )
  return (
    <div class="scroll"><form class="page invited" onSubmit={event => {
      event.preventDefault()
      named(() => void (guest ? lobby.enter() : lobby.join(invited)))
    }}>
      <h1 tabIndex={-1}>You are invited</h1>
      <p id={guest ? 'guest-notice' : undefined} class="lead">A friend asked you to join their party.{guest && ' ' + disclosure(guest.host)}</p>
      {problem && <Notice text={problem} />}
      <RoundRuns lobby={lobby} state={state} />
      {caution && <Notice text={caution} mistake={false} />}
      {entry}
      <div class="row">
        <Button kind="primary" disabled={busy}>{waiting ? 'Waiting' : busy ? 'Joining' : 'Join party'}</Button>
        {!guest && <Button kind="quiet" onClick={lobby.forgetInvitation}>Not now</Button>}
        {guest && waiting && <Button kind="quiet" onClick={() => { lobby.withdraw(); field.current?.focus() }}>Stop waiting</Button>}
      </div>
    </form></div>
  )
}

/** Asks somebody without a name for one, on the way to what they pressed. */
export function NameQuestion({ lobby, action, onDone, onClose }: { lobby: Lobby; action: string; onDone: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [nameless, setNameless] = useState(false)
  useLayoutEffect(() => dialog.current?.showModal(), [])
  return (
    <dialog ref={dialog} class="question" aria-labelledby="question-title" onClose={onClose}>
      <form class="entry" onSubmit={event => {
        event.preventDefault()
        const name = field.current!.value.trim()
        if (!validName(name)) { setNameless(true); return field.current!.focus() }
        lobby.remember({ name })
        onDone()
        dialog.current?.close()
      }}>
        <h2 id="question-title">What should friends call you?</h2>
        <label for="question-name">Your name</label>
        <input id="question-name" ref={field} aria-invalid={nameless} aria-describedby={nameless ? 'question-missing' : undefined} {...nameField(() => setNameless(false))} />
        {nameless && <p id="question-missing" class="mistake">Choose a name first.</p>}
        <div class="row end">
          <Button kind="quiet" onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button kind="primary">{action}</Button>
        </div>
      </form>
    </dialog>
  )
}
