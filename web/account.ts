import type { Game } from '../sdk/index'
import type { CodeRoute } from '../shared/accounts'
import type { accountClient, Pending, Session } from './network/accounts'
import type { Profile } from './profile'
import { changes, here, itemsOf, same, take, there, type Known, type Side } from './synced'

export type Client = ReturnType<typeof accountClient>
/** The settings of this device, as this window shows them. Whoever writes to them calls `changed`. */
export interface Device {
  read(): Profile
  /** Takes over what another window stored and this one has not heard of yet. */
  refresh(): void
  write(change: (profile: Profile) => Profile): void
}

export interface Difference { id: string; here: Known; account: Known }
/** For favourites a player can also keep both. */
export type Kept = 'here' | 'account' | 'both'

/** All that the pages know. An address, a code or a credential never comes here. */
export interface AccountView {
  /** Unconfirmed: this window is signed out, and the service did not say that it is too. */
  step: 'out' | 'code' | 'in' | 'unconfirmed'
  /** Where the player finds a code. */
  codes: CodeRoute
  /** The last press waits for the service. */
  busy: boolean
  /** Why the last press did not do what it should. */
  trouble: 'address' | 'busy' | 'offline' | 'digits' | 'wrong' | 'unsure' | 'expired' | 'spent' | null
  /** What came of the last press, or what happened by itself. */
  news: 'renewed' | 'left' | 'ended' | 'erased' | null
  /** Another code can be asked for. */
  renewable: boolean
  /** When the sign-in ends. */
  until: number | null
  sync: 'off' | 'checking' | 'synced' | 'differs' | 'away' | 'refused'
  /** When the account last answered with what is the same here. */
  checked: number | null
  differences: Difference[]
  /** What holds a value, on either side, that only another version knows. Nobody is asked about it, and nothing replaces it. */
  unreadable: string[]
  /** An erase was asked for and never confirmed. It outlives the sign-in, because the settings can still be there. */
  unerased: boolean
  /** What the player should hear once, also on another page. */
  aside: 'differs' | 'away' | 'ended' | null
}
export const signedOut: AccountView = { step: 'out', codes: 'mail', busy: false, trouble: null, news: null, renewable: false, until: null, sync: 'off', checked: null, differences: [], unreadable: [], unerased: false, aside: null }

const minute = 60_000
/** The service sends at most one code a minute, lets a code live for five and allows five wrong guesses at it. */
const renewal = minute, codeLife = 5 * minute, guesses = 5
/** Between two looks at the account when the player comes back to the window. */
const lookAgain = 30_000
/** Another window of this browser may be sending the same change right now. */
const letThemFinish = 2_000
const retryFirst = 30_000, retryLast = 5 * minute

/** Signing in, and keeping the chosen settings equal on both sides. Everything here lasts as long as the sign-in in this window, also the
 *  choice to sync. So it can never start anything for another account or in another window. Without an answer of the player it only passes on
 *  what they changed in this window after the account confirmed the same value. */
export function createAccount(client: Client, games: readonly Game[], device: Device, publish: (view: AccountView) => void, codesBy: CodeRoute = 'mail') {
  const items = itemsOf(games)
  let view: AccountView = { ...signedOut, codes: codesBy }
  function set(patch: Partial<AccountView>) {
    view = { ...view, ...patch }
    publish(view)
  }

  // Signing in and out. Every press gets a turn, so an answer to an abandoned one is ignored.
  let turn = 0
  let email = ''
  /** Newest first, for every address asked for. The service answers a request it ignores just like any other, so no handle may replace an earlier
   *  one before its time is over. Unsure: a code went out and no answer came, so the service may have used it. */
  let codes: { email: string; pending: Pending; at: number; wrong: number; unsure: boolean }[] = []
  const asked = () => codes.filter(code => code.email === email)
  let session: Session | null = null
  let timers: ReturnType<typeof setTimeout>[] = []
  function schedule(...plans: [at: number, work: () => void][]) {
    timers.forEach(clearTimeout)
    timers = plans.map(([at, work]) => setTimeout(work, Math.max(0, at - Date.now())))
  }

  /** What is left without a sign-in. */
  const reset = (patch: Partial<AccountView>) => set({ ...signedOut, codes: codesBy, unerased: unerased.size > 0, ...patch })

  async function ask(address = email) {
    if (view.busy) return
    const own = ++turn
    // To the service only the part before the @ is case-sensitive.
    email = address = address.replace(/@.*/, domain => domain.toLowerCase())
    if (codesBy === 'terminal' && !address.endsWith('@example.test')) return set({ trouble: 'address', news: null })
    const last = asked()[0]
    // A second request within a minute sends nothing.
    if (last && Date.now() - last.at < renewal) return enterCode()
    set({ busy: true, trouble: null, news: null, aside: null })
    const reply = await client.request(address)
    const now = Date.now(), fresh = codes.filter(({ at }) => now - at < codeLife), renewed = fresh.some(code => code.email === address)
    // Kept also when the player went back meanwhile, because the code is on its way.
    if (reply.type === 'pending') codes = [{ email: address, pending: reply, at: now, wrong: 0, unsure: false }, ...fresh]
    if (own !== turn) return
    if (reply.type !== 'pending') return set({ busy: false, trouble: reply.type === 'invalid' ? 'address' : reply.type })
    enterCode(renewed)
  }

  function enterCode(renewed = false) {
    const { at } = asked()[0]!
    set({ step: 'code', busy: false, trouble: null, news: renewed ? 'renewed' : null, aside: null, renewable: Date.now() - at >= renewal })
    schedule([at + renewal, () => set({ renewable: true })], [at + codeLife, () => { if (!view.busy) set({ trouble: 'expired', news: null }) }])
  }

  async function verify(text: string) {
    if (view.busy || view.step !== 'code') return
    const code = text.replace(/[\s-]/g, '')
    if (!/^[0-9]{8}$/.test(code)) return set({ trouble: 'digits', news: null })
    const own = ++turn, tried = asked(), newest = tried[0]!, { unsure } = newest
    set({ busy: true, trouble: null, news: null })
    newest.unsure = true
    for (const entry of tried) {
      const reply = await entry.pending.verify(code)
      if (own !== turn) {
        // Nobody waits for this one any more.
        if (reply.type === 'session') void reply.revoke()
        return
      }
      if (reply.type === 'session') return enter(reply)
      if (reply.type !== 'invalid') return set({ busy: false, trouble: reply.type })
      entry.wrong++
    }
    newest.unsure = unsure
    set({ busy: false, trouble: unsure ? 'unsure' : Date.now() - newest.at >= codeLife ? 'expired' : tried.every(({ wrong }) => wrong >= guesses) ? 'spent' : 'wrong' })
  }

  /** Back to the address. The same one again leads to the code that was asked for. */
  function restart() {
    turn++
    schedule()
    set({ step: 'out', busy: false, trouble: null, news: null })
  }

  /** Whose account this is. It tells only which erase a confirmation belongs to, and leaves this page no more than the address itself. */
  let owner = ''
  function enter(next: Session) {
    session = next
    owner = email
    // One success ends every code of this address.
    codes = codes.filter(code => code.email !== email)
    email = ''
    forget()
    schedule([next.expiresAt, ended])
    reset({ step: 'in', until: next.expiresAt })
  }

  /** The service ended it, or its time is over. This device keeps its settings. */
  function ended() {
    turn++
    const synced = view.sync !== 'off'
    session = null
    forget()
    schedule()
    reset({ news: 'ended', aside: synced ? 'ended' : null })
  }

  /** From the first press on, nothing else goes to the account. An erase that still waits for its answer does not hold the player back. */
  let leaving: Session | null = null
  async function leave() {
    const going = session ?? leaving
    if (!going || leaving && view.busy) return
    const own = ++turn
    leaving = going
    session = null
    forget()
    schedule([going.expiresAt, left])
    set({ busy: true, trouble: null, news: null, aside: null, unerased: unerased.size > 0, ...unsynced })
    const { type } = await going.revoke()
    if (own !== turn) return
    if (type === 'revoked') return left()
    set({ step: 'unconfirmed', busy: false, trouble: type === 'busy' ? 'busy' : 'offline' })
  }
  function left() {
    turn++
    leaving = null
    schedule()
    reset({ news: 'left' })
  }

  // The settings. For each of them three values decide: the one here, the one in the account, and the last one that an answer of the account
  // showed on both sides. Where only this device moved on from that one, the change goes along. Everything else is for the player.
  let stored: { version: number; side: Side } | null = null
  /** A comparison may still be on screen after another device changed the account. */
  let decision: { kept: Record<string, Kept>; seen: Difference[] } | null = null
  /** What the account confirmed while it was the same here, or what it had when the player decided about it. A write without an answer changes
   *  nothing in here, because nobody knows who wrote an equal value. */
  let agreed: Record<string, Known> = {}
  /** What another window changed. That can be the work of another account, so it is no choice of this player. */
  const doubted = new Set<string>()
  /** What this device had when it last changed. */
  let shown: Side = {}
  /** An answer from before the choice to sync changed counts for nothing. */
  let era = 0
  let overdue = false, looked = 0, heard = 0, tries = 0
  let retry: ReturnType<typeof setTimeout> | undefined, later: ReturnType<typeof setTimeout> | undefined
  /** What the player has heard since both sides were last equal. */
  let told: AccountView['aside'] = null
  const unsynced = { sync: 'off', differences: [], unreadable: [] } satisfies Partial<AccountView>
  const mine = () => here(items, games, device.read())
  function forget() {
    era++
    stored = told = null
    decision = null
    agreed = {}
    doubted.clear()
    overdue = false
    tries = 0
    clearTimeout(retry)
    clearTimeout(later)
  }

  /** The player's choice for this sign-in, in this window. */
  function sync(on: boolean) {
    if (!session || view.busy || on === (view.sync !== 'off')) return
    forget()
    if (!on) return set({ ...unsynced, aside: null })
    shown = mine()
    set({ sync: 'checking', news: null, trouble: null })
    void run()
  }

  /** The settings of this device changed, here or in another window of this browser. */
  function changed(elsewhere = false) {
    if (!session || view.sync === 'off') return
    const before = shown
    shown = mine()
    if (elsewhere) for (const { id } of items) if (!same(before[id], shown[id])) doubted.add(id)
    // Nobody should answer for a value that is gone.
    if (stored && view.sync === 'differs') show(compared().open)
    if (!elsewhere) return void run()
    if (view.sync === 'synced') set({ sync: 'checking' })
    clearTimeout(later)
    later = setTimeout(check, letThemFinish)
  }

  /** Without a difference left, the account still has to confirm that. */
  const show = (differences: Difference[]) => set({ sync: differences.length ? 'differs' : 'checking', differences })

  function compared() {
    const { side } = stored!, device = mine(), open: Difference[] = [], unreadable: string[] = [], own: typeof items = []
    /** Equal by itself, without an answer that says so. A player who passes the value on the way to another one agrees to nothing. */
    let unproven = false
    for (const item of items) {
      const { id } = item, here = device[id]!, account = side[id]!
      if (here === null || account === null) unreadable.push(id)
      else if (same(here, account)) unproven ||= doubted.has(id) || !same(agreed[id], account)
      else if (!doubted.has(id) && same(agreed[id], account)) own.push(item)
      else open.push({ id, here, account })
    }
    return { device, open, own, unreadable, unproven }
  }

  /** What the account says, next to what this device has now and what it sent. */
  function hear({ version, ...reply }: { version: number } & Parameters<typeof there>[2], sent: Side = {}) {
    const device = mine()
    stored = { version, side: there(items, games, reply) }
    heard = Date.now()
    for (const { id } of items) {
      const account = stored.side[id]!
      if (account === null) continue
      if (same(account, device[id])) doubted.delete(id)
      if (same(account, device[id]) || same(account, sent[id])) agreed[id] = account
    }
  }

  let running = false, again = false
  async function run() {
    again = true
    if (running) return
    running = true
    while (again) {
      again = false
      await compare()
    }
    running = false
  }

  async function compare() {
    const user = session, now = era
    if (!user || view.sync === 'off') return
    const answer = decision
    decision = null
    if (answer || !stored || overdue || compared().unproven) {
      looked = Date.now()
      // Whoever asks for another look meanwhile gets one.
      overdue = false
      const reply = await user.readSettings()
      // An answer given during this read has queued a fresh one of its own.
      if (now !== era || decision) return
      if (reply.type !== 'settings') return fail(user, reply.type)
      if (answer) device.refresh()
      hear(reply)
    }
    const { device: local, open, own, unreadable } = compared()
    if (open.length) {
      clearTimeout(retry)
      if (answer && JSON.stringify(open) === JSON.stringify(answer.seen)) return apply(answer.kept, open)
      return set({ sync: 'differs', differences: open, unreadable, ...tell('differs') })
    }
    if (!own.length) {
      tries = 0
      told = null
      clearTimeout(retry)
      return set({ sync: 'synced', checked: heard, differences: [], unreadable, aside: null })
    }
    if (view.sync !== 'away') set({ sync: 'checking', differences: [], unreadable })
    const reply = await user.updateSettings(stored!.version, changes(own, stored!.side, local))
    if (now !== era) return
    if (reply.type === 'settings') {
      hear(reply, local)
      // It says yes and shows something else. Asking again would go on forever.
      if (own.some(({ id }) => stored!.side[id] !== null && !same(stored!.side[id], local[id]))) return fail(user, 'invalid')
    } else if (reply.type === 'conflict') overdue = true
    else return fail(user, reply.type)
    again = true
  }

  async function fail(user: Session, type: string) {
    const now = era
    overdue = true
    // The same word stands for a session that ended and for settings the service does not take.
    const reason = type === 'invalid' ? (await user.status()).type : type
    if (now !== era) return
    if (reason === 'invalid') return ended()
    clearTimeout(retry)
    if (reason === 'active') return set({ sync: 'refused', differences: [], unreadable: [], aside: null })
    retry = setTimeout(check, Math.min(retryFirst * 2 ** tries++, retryLast))
    set({ sync: 'away', differences: [], unreadable: [], ...tell('away') })
  }

  function tell(aside: AccountView['aside']) {
    if (told === aside) return {}
    told = aside
    return { aside }
  }

  /** Looks at what the account has now. */
  function check() {
    overdue = true
    void run()
  }
  const comeBack = () => { if (session && Date.now() - looked >= lookAgain) check() }
  globalThis.addEventListener?.('focus', comeBack)
  globalThis.addEventListener?.('online', comeBack)

  /** The player's answer, one for every difference that they saw. When something changed since, they get to see that instead. */
  function decide(kept: Record<string, Kept>, seen: Difference[]) {
    if (!stored || view.sync !== 'differs') return
    device.refresh()
    const { open } = compared()
    if (JSON.stringify(open) !== JSON.stringify(seen)) return show(open)
    if (open.some(({ id }) => !kept[id])) return
    decision = { kept, seen }
    for (const { id } of open) doubted.add(id)
    set({ sync: 'checking', differences: [], aside: null })
    void run()
  }

  function apply(kept: Record<string, Kept>, open: Difference[]) {
    const chosen: Side = {}
    for (const { id, here, account } of open) {
      // They saw what the account has. From here on it only needs what this device has.
      agreed[id] = account
      doubted.delete(id)
      if (kept[id] === 'account') chosen[id] = account
      if (kept[id] === 'both' && Array.isArray(here) && Array.isArray(account)) chosen[id] = [...new Set([...account, ...here])]
    }
    device.write(take(items, games, chosen))
  }

  /** The accounts that can still hold what the player wanted out of them, each with the press that asked last. */
  const unerased = new Map<string, number>()
  /** Takes everything out of the account. Sync stops here first, or this device would fill it again. */
  async function erase() {
    const user = session, whose = owner
    if (view.busy || !user) return
    const own = ++turn
    forget()
    unerased.set(whose, own)
    set({ busy: true, trouble: null, news: null, aside: null, ...unsynced })
    const outcome = await empty(user)
    // It counts whenever it comes, also after the player signed out. It says nothing about a later press.
    if (outcome === 'settings' && unerased.get(whose) === own) unerased.delete(whose)
    if (own === turn && outcome === 'invalid') return ended()
    set({ unerased: unerased.size > 0, ...own === turn && { busy: false, news: outcome === 'settings' ? 'erased' : null } })
  }
  async function empty(user: Session) {
    // Another device can write in between. After this sign-in nothing more is sent, because the settings can be newer than the wish to erase them.
    for (let attempt = 0; attempt < 3 && session === user; attempt++) {
      const found = await user.readSettings()
      if (session !== user) break
      const { type } = found.type === 'settings' ? await user.eraseSettings(found.version) : found
      if (type === 'invalid') {
        if (session !== user) break
        return (await user.status()).type
      }
      if (type !== 'conflict') return type
    }
    return 'conflict'
  }

  return {
    view: () => view,
    ask, verify, restart, leave, erase, changed, check, decide,
    /** The player goes on without the word of the service. */
    settle: () => { turn++; leaving = null; schedule(); reset({}) },
    sync,
    /** The player has read it. */
    seen: () => { if (view.aside) set({ aside: null }) }
  }
}
export type Account = ReturnType<typeof createAccount>
