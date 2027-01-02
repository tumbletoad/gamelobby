import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog } from '../../sdk/index'
import type { AccountView, Difference, Kept } from '../account'
import type { Lobby } from '../lobby'
import { itemsOf, type Known } from '../synced'
import { Confirm } from './confirm'
import { Button, display, Notice, Switch } from './controls'

type Props = { lobby: Lobby; view: AccountView; catalog: Catalog }

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
export const themes = [{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }] as const

const troubles: Record<NonNullable<AccountView['trouble']>, string> = {
  address: 'This address cannot be used. Check it for mistakes. Accents and quotes do not work here.',
  busy: 'The account service is busy. Try again in a moment.',
  offline: 'The account service does not answer. Check your connection and try again.',
  digits: 'The code has eight digits.',
  wrong: 'That code is not right or no longer works. Check it, or ask for a new one.',
  unsure: 'That code is not accepted. It may have been used already. Ask for a new one.',
  expired: 'This code has expired. Ask for a new one.',
  spent: 'Too many wrong codes. Ask for a new one.'
}
const news: Record<NonNullable<AccountView['news']>, string> = {
  renewed: 'You asked for a new code. An earlier one still works until it expires.',
  left: 'You are signed out. Everything on this device is still here.',
  ended: 'Your sign-in has ended. Everything on this device is still here.',
  erased: 'Your account stores no settings any more. Everything on this device is still here.'
}
const states: Record<AccountView['sync'], string> = {
  off: 'Sync is off. Nothing is read from your account or sent to it.',
  checking: 'Comparing this device with your account.',
  synced: 'This device and your account are the same.',
  differs: 'This device and your account differ. Nothing has changed.',
  away: 'Not in sync right now, because the account service does not answer. Your changes stay on this device. GameLobby tries again by itself.',
  refused: 'Your account did not take these settings. They stay on this device.'
}

/** Only there when this page has an account service. Every step keeps the keyboard within it. */
export function AccountSettings({ lobby, view, catalog }: Props) {
  const box = useRef<HTMLElement>(null), { step, news: last } = view
  const here = !!box.current?.contains(document.activeElement)
  // The heading is hidden on phones. Follow the step with a visible field or result.
  const first = step === 'in' ? '#account-session' : step === 'unconfirmed' ? '#account-unconfirmed'
    : step === 'out' && last ? '#account-news' : '.field'
  useLayoutEffect(() => {
    if (here) box.current!.querySelector<HTMLElement>(first)?.focus()
  }, [step, last === 'renewed'])
  useLayoutEffect(() => {
    if (here && !box.current!.contains(document.activeElement)) {
      box.current!.querySelector<HTMLElement>(step === 'in' ? '#account-outcome' : first)?.focus()
    }
  })
  // What a player reads here needs no message on another page. Behind an open tab nobody reads it.
  useLayoutEffect(() => { if (view.aside && !box.current!.closest('[inert]') && box.current!.checkVisibility({ visibilityProperty: true })) lobby.account!.seen() })
  const Step = { out: Address, code: Code, in: SignedIn, unconfirmed: Unconfirmed }[step]
  return (
    <section ref={box} class="account" aria-label="Account" aria-busy={view.busy} onClickCapture={event => {
      // WebKit can leave the keyboard on the page body after a button press.
      if (document.activeElement === document.body && event.target instanceof Element) event.target.closest('button')?.focus({ preventScroll: true })
    }}>
      <h2 class="heading" tabIndex={-1}>Account</h2>
      <p class="note" role="status" id="account-news" tabIndex={-1}>{view.busy ? 'Waiting for the account service.' : last && news[last]}</p>
      {view.unerased && step !== 'in' && <Unerased />}
      <Step lobby={lobby} view={view} catalog={catalog} />
    </section>
  )
}

const Trouble = ({ view: { trouble, codes } }: { view: AccountView }) => trouble && <p id="account-trouble" class="mistake" role="alert">{trouble === 'address' && codes === 'terminal' ? 'This trial only takes an address that ends in @example.test, such as player@example.test.' : troubles[trouble]}</p>

/** It stays until an erase is confirmed, whoever is signed in by then. */
const Unerased = () => <p class="mistake" role="alert">The account service did not confirm the erase, so your synced settings may still be in that account. Sign in to it and erase them again.</p>

function Address({ lobby, view }: Props) {
  const { trouble, codes } = view
  return (
    <form class="fields step" noValidate onSubmit={event => {
      event.preventDefault()
      void lobby.account!.ask(new FormData(event.currentTarget).get('address')!.toString().trim())
    }}>
      <p>You need no account to play. {codes === 'terminal' ? 'This is a trial on this computer. Here you can keep your theme, favorites and some game settings the same between browsers.' : 'With one you can keep your theme, favorites and some game settings the same on all your devices.'} Signing in by itself copies nothing.</p>
      <p>An account stores a scrambled form of your email address and the settings you choose to sync. It never holds your name, your history or who you play with.</p>
      {codes === 'terminal' && <p>The trial sends no mail. Use a made-up address that ends in @example.test, such as player@example.test. The code appears in the terminal window where the trial was started.</p>}
      <label for="account-address">Email address</label>
      <div class="row">
        <input id="account-address" class="field" name="address" type="email" autocomplete={codes === 'terminal' ? 'off' : 'email'} autocapitalize="none" spellcheck={false}
          aria-invalid={trouble === 'address'} aria-describedby={trouble ? 'account-trouble' : undefined} />
        <Button>Ask for a code</Button>
      </div>
      <Trouble view={view} />
    </form>
  )
}

function Code({ lobby, view }: Props) {
  const { trouble, renewable, codes } = view
  const field = useRef<HTMLInputElement>(null)
  // The next try replaces the last one.
  useLayoutEffect(() => { if (trouble && document.activeElement === field.current) field.current!.select() }, [trouble])
  return (
    <form class="fields step" noValidate onSubmit={event => {
      event.preventDefault()
      void lobby.account!.verify(field.current!.value)
    }}>
      <p id="account-code-about">{codes === 'terminal'
        ? 'This trial sends no mail. Look for a code of eight digits in the terminal window where it was started. The code works for five minutes.'
        : 'Look in your mail for a code of eight digits. It can take a minute, and the code works for five. GameLobby cannot see whether a mail arrived, so check the address and your spam folder if you find none.'}</p>
      <label for="account-code">Code</label>
      <div class="row">
        <input ref={field} id="account-code" class="field digits" inputMode="numeric" autocomplete="one-time-code" spellcheck={false}
          aria-invalid={!!trouble && trouble !== 'busy' && trouble !== 'offline'} aria-describedby={trouble ? 'account-trouble' : 'account-code-about'} />
        <Button>Sign in</Button>
      </div>
      <Trouble view={view} />
      <div class="row others">
        <Button kind="quiet" disabled={!renewable} describedBy="account-renewal" onClick={() => void lobby.account!.ask()}>Ask for a new code</Button>
        <Button kind="quiet" onClick={lobby.account!.restart}>Use another address</Button>
      </div>
      <p id="account-renewal">You can ask again after a minute, and for three codes in a quarter of an hour.{codes === 'terminal' && ' A code for a server counts too.'}</p>
    </form>
  )
}

function Unconfirmed({ lobby, view }: Props) {
  return (
    <div class="fields step">
      <p id="account-unconfirmed" tabIndex={-1}>You are signed out here, and everything on this device is still there. The account service did not confirm the sign-out. Without that, this sign-in ends by itself at {clock.format(view.until!)}.</p>
      <Trouble view={view} />
      <div class="row others">
        <Button onClick={() => void lobby.account!.leave()}>Try again</Button>
        <Button kind="quiet" onClick={lobby.account!.settle}>Leave it</Button>
      </div>
    </div>
  )
}

const list = (words: string[]) => words.length < 2 ? words.join() : words.slice(0, -1).join(', ') + ' and ' + words.at(-1)

function SignedIn({ lobby, view, catalog }: Props) {
  const { until, sync, checked, busy, unerased, differences, unreadable } = view
  const covered = catalog.games.flatMap(({ id, name }) => {
    const labels = itemsOf(catalog.games).flatMap(({ setting }) => setting?.game.id === id ? [setting.field.label] : [])
    return labels.length ? [`For ${name}: ${list(labels)}.`] : []
  })
  return (
    <>
      <div class="fields">
        <div class="setting">
          <div>
            <span id="account-session" tabIndex={-1}>Signed in until {clock.format(until!)}</span>
            <p>Reloading this page or closing it signs you out too.</p>
          </div>
          <Button onClick={() => void lobby.account!.leave()}>Sign out</Button>
        </div>
        <div class="setting">
          <div>
            <label for="account-sync">Sync settings on this device</label>
            <p id="account-covers">This covers your theme and your favorites. {covered.join(' ')} Your name, history, controls, sound, graphics and downloads stay on this device.</p>
            <p>Where this device and your account differ, you choose what to keep. Sync works in this window until you sign out, so you turn it on again after each sign-in.</p>
          </div>
          <Switch id="account-sync" checked={sync !== 'off'} disabled={busy} describedBy="account-covers" onChange={lobby.account!.sync} />
        </div>
        <div class="sync">
          <p class="note" role="status" id="account-outcome" tabIndex={-1}>{sync === 'synced' && unreadable.length ? 'Everything else is the same on this device and in your account.' : states[sync]}</p>
          {sync === 'synced' && <p class="note">Checked at {clock.format(checked!)}.</p>}
          {(sync === 'synced' || sync === 'away' || sync === 'refused') && <Button onClick={lobby.account!.check}>{sync === 'synced' ? 'Check now' : 'Try now'}</Button>}
        </div>
        {unreadable.length > 0 && <p class="note">Left out: {list(unreadable.map(id => title(catalog, id)))}. This version of GameLobby or your account service does not know that setting or the value it has. Nothing replaces it.</p>}
      </div>
      {sync === 'differs' && <Differences key={JSON.stringify(differences)} lobby={lobby} differences={differences} catalog={catalog} />}
      <div class="fields">
        <div class="setting">
          <div>
            <span>Erase synced settings from your account</span>
            <p>This also turns off sync here. Copies on your devices stay, and so does the account itself.</p>
          </div>
          <Confirm ask="Erase them now?" onConfirm={() => void lobby.account!.erase()}>Erase</Confirm>
          {unerased && <Unerased />}
        </div>
      </div>
    </>
  )
}

function title({ games }: Catalog, id: string) {
  const setting = itemsOf(games).find(item => item.id === id)?.setting
  return setting ? `${setting.game.name}: ${setting.field.label}` : id === 'theme' ? 'Theme' : 'Favorites'
}

/** What one side has, in words. For favorites it names what only that side has. */
function words({ games }: Catalog, id: string, value: Known, other: Known): string {
  if (Array.isArray(value) && Array.isArray(other)) {
    const own = value.filter(game => !other.includes(game)).map(id => games.find(game => game.id === id)?.name ?? id), both = value.length - own.length
    return own.length ? own.join(', ') + (both ? ` and ${both} in both` : '') : both ? `Only the ${both} in both` : 'None'
  }
  const field = itemsOf(games).find(item => item.id === id)?.setting?.field
  return field && !Array.isArray(value) ? display(field, value) : themes.find(theme => theme.value === value)?.label ?? String(value)
}

/** Nothing is chosen in advance, and nothing happens before the last button. */
function Differences({ lobby, differences, catalog }: { lobby: Lobby; differences: Difference[]; catalog: Catalog }) {
  const [kept, keep] = useState<Record<string, Kept>>({})
  const remaining = differences.filter(({ id }) => !kept[id]).length
  const all = (side: Kept) => keep(Object.fromEntries(differences.map(({ id }) => [id, side])))
  return (
    <form class="fields step differences" onSubmit={event => {
      event.preventDefault()
      lobby.account!.decide(kept, differences)
    }}>
      <p>Choose what to keep{differences.length > 1 && ' in each row'}. Afterwards both have it.</p>
      {differences.length > 1 && (
        <div class="row">
          <Button onClick={() => all('here')}>All from this device</Button>
          <Button onClick={() => all('account')}>All from my account</Button>
        </div>
      )}
      {differences.map(({ id, here, account }) => {
        const sides: [side: Kept, name: string, text: string][] = [['here', 'This device', words(catalog, id, here, account)], ['account', 'My account', words(catalog, id, account, here)]]
        if (Array.isArray(here) && Array.isArray(account) && here.some(game => !account.includes(game)) && account.some(game => !here.includes(game))) {
          sides.push(['both', 'Both', `All ${new Set([...here, ...account]).size}`])
        }
        return (
          <fieldset key={id}>
            <legend>{title(catalog, id)}</legend>
            {sides.map(([side, name, text]) => (
              <label key={side}>
                <input type="radio" name={`keep-${id}`} checked={kept[id] === side} onChange={() => keep({ ...kept, [id]: side })} />
                <span><small>{name}</small> {text}</span>
              </label>
            ))}
          </fieldset>
        )
      })}
      <div class="row">
        <Button kind="primary" describedBy="account-left" disabled={remaining > 0}>Keep {differences.length > 1 ? 'these' : 'this'}</Button>
        <span class="note" role="status" id="account-left">{remaining > 0 && (remaining === 1 ? '1 choice left' : `${remaining} choices left`)}</span>
      </div>
    </form>
  )
}

const asides: Record<NonNullable<AccountView['aside']>, string> = {
  away: 'This device is not in sync with your account right now. Your changes stay here and go along later.',
  differs: 'This device and your account have different settings. Nothing has changed.',
  ended: 'Your sign-in has ended, so this device no longer syncs. Everything on it is still here.'
}
/** Once, on whatever page the player is. It asks for nothing that cannot wait. */
export function AccountAside({ lobby, aside, onLeave }: { lobby: Lobby; aside: NonNullable<AccountView['aside']>; onLeave?: () => void }) {
  function open() {
    onLeave?.()
    lobby.show('settings')
    lobby.turnTo('account')
  }
  return (
    <div class="unsaved">
      <Notice mistake={false} text={asides[aside]} onClose={lobby.account!.seen}>
        {aside !== 'away' && <Button onClick={open}>{aside === 'differs' ? 'Compare' : 'Sign in'}</Button>}
      </Notice>
    </div>
  )
}
