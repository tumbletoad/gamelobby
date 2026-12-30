import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Internet } from '../../desktop/bridge'
import type { Lobby } from '../lobby'
import { Confirm } from './confirm'
import { Button, Switch } from './controls'

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
/** A round that starts with less than this left might not finish in time. */
const soon = 60 * 60_000

const troubles: Record<NonNullable<Internet['error']>, (host: string) => string> = {
  unreachable: host => `No answer from ${host}.`,
  refused: host => `${host} did not accept this party.`,
  version: host => `${host} runs a different version of GameLobby.`,
  busy: host => `${host} has no room right now. Try again later.`,
  expired: () => 'The time for sharing ran out. Turn it on again to invite more friends.'
}
const answers = {
  '': '', copied: '',
  busy: 'There is no room for another link right now. Try again in a moment.',
  unreachable: 'No link was made. Try again.'
}

const leaving = 'Friends who came this way leave when it ends or when you turn it off.'

/** What a friend and the host both read before anything goes through somebody else's computer. */
export const disclosure = (host: string) => `Connections go through ${host}. Its operator can see names, IP addresses and match data.`

/** When sharing ends, as soon as that is near enough to matter. */
export function useEnding(internet: Internet | null): string {
  const [now, setNow] = useState(Date.now)
  const until = internet?.state === 'on' ? internet.until : null
  useEffect(() => {
    if (until === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(timer)
  }, [until])
  return until !== null && until - now < soon ? clock.format(until) : ''
}

/** Leaves once there is time again. A player who was on it stays in the same panel or page. */
export function Renew({ lobby }: { lobby: Lobby }) {
  const box = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const own = box.current!
    return () => {
      if (own.contains(document.activeElement)) (own.closest<HTMLElement>('.sheet') ?? document.querySelector('h1'))?.focus({ preventScroll: true })
    }
  }, [])
  return <span ref={box}><Button onClick={lobby.renewInternet}>Renew for two hours</Button></span>
}

/** The host's way to end it, or to add time, while a round runs. */
export function InternetSharing({ lobby, internet }: { lobby: Lobby; internet: Internet }) {
  const ending = useEnding(internet)
  const { until, guests: { length } } = internet
  return (
    <section class="fields" aria-label="Internet sharing">
      <header><h3>Internet sharing</h3></header>
      <p class="note">{until !== null && `Open until ${clock.format(until)}. `}{leaving}</p>
      <div class="row">
        {ending && <Renew lobby={lobby} />}
        <Confirm ask={length ? `Disconnect ${length} ${length === 1 ? 'friend' : 'friends'}?` : 'Stop sharing now?'} onConfirm={() => lobby.openInternet(false)}>
          Stop internet sharing
        </Confirm>
      </div>
    </section>
  )
}

/** Only there when this player has a relay. */
export function InternetInvite({ lobby, internet: { operator, state, error, links, until } }: { lobby: Lobby; internet: Internet }) {
  const [answer, setAnswer] = useState<keyof typeof answers>('')
  const open = state === 'on'
  useEffect(() => { if (!open) setAnswer('') }, [open])
  useEffect(() => {
    if (answer !== 'copied') return
    const timer = setTimeout(() => setAnswer(''), 2500)
    return () => clearTimeout(timer)
  }, [answer])
  const [first] = links
  return (
    <>
      <div class="setting elsewhere">
        <div>
          <label for="invite-internet">Invite over the internet</label>
          <p id="internet-notice">{disclosure(operator)}</p>
          {error && <p class="mistake" role="alert">{troubles[error](operator)}</p>}
        </div>
        <Switch id="invite-internet" describedBy="internet-notice" checked={state !== 'off'} onChange={lobby.openInternet} />
      </div>
      {state === 'connecting' && <p class="note" role="status">Connecting</p>}
      {open && (
        <>
          <Button icon={answer === 'copied' ? 'check' : 'copy'} class="one-use" onClick={async () => setAnswer(await lobby.copyInternetLink())}>
            {answer === 'copied' ? 'Copied' : 'Copy one-use link'}
          </Button>
          <p class="note" role="status">
            {answers[answer] || (first === undefined ? 'Each link lets one friend in.'
              : links.length === 1 ? `One friend can join with this link until ${clock.format(first)}.`
              : `${links.length} unused links. The first expires at ${clock.format(first)}.`)}
          </p>
          {until !== null && <p class="note">Open until {clock.format(until)}. {leaving}</p>}
        </>
      )}
    </>
  )
}
