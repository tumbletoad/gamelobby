import type { Catalog, Settings, Value } from '../sdk/index'
import { advanceDelay, selectionKey, validName, type Command, type DownloadStatus, type Event, type Room, type VisitCommand } from '../shared/protocol'
import type { CodeRoute } from '../shared/accounts'
import type { DesktopBridge, Internet, Sharing } from '../desktop/bridge'
import { createAccount, type Account, type AccountView, type Client } from './account'
import { fetchCatalog } from './catalog'
import { attend, close, fitLayout, follow, keyOf, move, noDocuments, open, show, shownIn, type Doc, type Documents, type Layout } from './documents'
import { openGuidePage, type Guide } from './guide'
import { connectRoom, connectVisit, type VisitEntry, type VisitHandlers, type VisitInvitation } from './network'
import { listServers } from './network/directory'
import type { ServerListing } from '../shared/directory'
import type { ProposalAnswer } from '../shared/proposal'
import { askAgain, redeem } from './network/internet'
import { VerificationError, clearPackageCache, packageInventory, preload, removePackage, saveCore } from './packages'
import { inventory, memoryEvictions, packageInventory as heldPackages } from './storage'
import { focusGame, mountGame, type LoadFailure } from './frame'
import { fitSettings, found, loadProfile, profileKey, readProfile, saveProfile, themeOf, type Profile } from './profile'
import { Pending, edited } from './pending'
import { apply, choose, findHeld, markPlayer, valuesOf, type Choices, type Edits } from './bindings'
import { addRound, clearRounds, isHistory, keepHistory, keepsHistory, loadRounds, roundOf, type Round } from './rounds'
import { takeOlder } from './older'
import { app, store, toldKey } from './store'
import { browsed, firstView, type Kept, type View } from './library'
import { anyServer, type ServerFilters, type Servers } from './servers'
import { codeIn, findGame, findMap, guestLink, loadAdvice, passLink, readInvitation } from './rules'

export type Page = 'games' | 'servers' | 'party' | 'history' | 'settings'

export type SectionId = 'general' | 'account' | 'controls' | 'games' | 'downloads'

export interface State {
  catalog: Catalog
  page: Page
  /** Where the player is in the library, and what they look for there. */
  view: View
  /** The part of Settings that shows, and what was last chosen in each part that is about one game or kind of game. */
  section: SectionId
  places: Partial<Record<SectionId, string>>
  /** The tab of a game that led to Settings or to the open servers, and the page it was on. Going anywhere else forgets it. */
  origin: { gameId: string; page: Page } | null
  /** The values of every game before the last change of a control, so a key that became free can go to another action. */
  before: Record<string, Settings>
  profile: Profile
  /** Finished rounds on this device, newest first. */
  rounds: Round[]
  recording: boolean
  /** The player just cleared the history here, and all of it went. */
  cleared: boolean
  /** The match that gave a new player of the app a first result, without a history to keep it. */
  offer: string
  /** This browser refused to save something, and the player has not dismissed that yet. */
  unsaved: boolean
  link: 'offline' | 'connecting' | 'online' | 'reconnecting'
  room: Room | null
  selfId: string
  /** The code this page was opened with. */
  invited: string
  /** When the next round starts by itself, on the clock of this page. Null also for who came halfway, because clocks differ. */
  due: number | null
  /** The result beside a countdown that this player saw outside the party page. Why it stopped belongs there too. */
  counted: string
  /** The party is still playing a round. This page tries to join when it ends. */
  waiting: boolean | 'joining' | 'watching' | 'unwatchable'
  /** The invitation in the field on the first page. */
  pasted: string
  inviteUrl: string
  /** The party runs on this computer, through the desktop app. */
  hosting: boolean
  problem: string
  /** Own game download, 0 to 1. */
  progress: number
  /** What the game measured of its own preparation, 0 to 1. Null until it reports anything. */
  preparation: number | null
  /** Who only watches can be later than the round itself, and the lobby covers the game until then. */
  started: boolean
  /** The game here is ready. Of a player the room says so as well. */
  prepared: boolean
  /** Whether a game got the mouse without the system's acceleration, as it last said itself. */
  raw: Record<string, boolean>
  /** The next round of the queue, while it downloads behind the one that runs. */
  ahead: { gameId: string; mapId: string; progress: number } | null
  /** A game the player asked to download ahead, or the one that did not finish. With several maps, `progress` is about all of them and `current` about the one on its way. */
  saving: { gameId: string; mapId?: string; all?: string[]; party: boolean; progress: number; current?: { index: number; progress: number }; state: 'busy' | 'failed'; /** It came with the party, without a press for this download. */ auto?: boolean; outdated?: boolean; /** Everything arrived, and this browser had no room to keep it all. */ full?: boolean; /** The map that stopped a download of them all. */ at?: string } | null
  /** Games this browser holds completely, as far as it last could tell. */
  cores: string[]
  /** What this browser holds per game, complete or not, and all of it together. Files that games share count once in the total. */
  kept: Record<string, Kept>
  keptBytes: number | null
  /** This browser holds files in memory only, or it could not hold any other way. */
  fleeting: boolean
  /** The game and map known to be complete on this device, as `choice` writes them. */
  ready: string
  /** Goes up whenever the stored game files change, in this window or another. */
  files: number
  /** The game stopped here while the round goes on for the others. */
  interrupted: LoadFailure | null
  /** The game that reported a graphics problem here. Until the player agrees, no other one starts in this tab or window. */
  paused: string
  /** The party waits with a round that has not begun here, because games are paused. */
  held: boolean
  desktop: DesktopBridge | null
  sharing: Sharing | null
  /** The subnet the host chose for the invitation, on a computer with several networks. Its address can change. */
  network: string
  /** The guide in a window of its own, or beside a round. Anywhere else it is one of the documents. */
  guide: Guide | null
  /** Open servers. Null where nothing lists them. */
  servers: Servers | null
  /** The games and guides that are open in the lobby. Where they show is in the profile. */
  documents: Documents
  /** This player's way to friends elsewhere. Null when there is none. */
  internet: Internet | null
  /** This page made the party. It leads it until it leaves, and only it may open the party to the internet. */
  created: boolean
  /** This page came from a relay. Its link gives one seat, so afterwards only a new link helps. */
  guest: { host: string; used: boolean } | null
  /** The host of an invitation that only a browser can join. */
  elsewhere: string
  /** On the way to an open server, and where its operator asks for a password or an account. Without a server it goes with the party. */
  going: { server: ServerListing; access: string } | null
  /** The plan whose server did not let this player in, while their answer still stands. */
  stranded: string
  /** The party that stays together while this player is on a server. */
  home: { room: Room; selfId: string; link: State['link'] } | null
  /** Null when this page has no account service, and then nothing tells of one. */
  account: AccountView | null
}

type Connection = ReturnType<typeof connectRoom>
/** The text is empty for the one-use link this page was opened with. */
type Entry = { text: string; name: string; edited: boolean; tries: number; spectator?: true }
type Edit = { scope: 'game' | 'map' | 'player'; id: string; value: Value; until: number }

const refusals = {
  used: 'Somebody already used this link.',
  expired: 'This link has expired.',
  offline: 'The party did not answer. Try again in a moment.',
  busy: 'It is busy right now. Try again in a moment.'
}

/** What helps someone who could not enter. The host's own words serve for the rest. */
const entryProblems: Partial<Record<Extract<Event, { type: 'error' }>['code'], string>> = {
  'room-not-found': 'This party is no longer there. Ask the host for a new link.',
  'room-full': 'This party is full.',
  'in-progress': 'A round is still going. Join again when it is over.'
}
/** The app cannot join this friend. A browser can, because it plays with the friend's own files. */
export const otherBuild = (host: string) =>
  `Your friend has a different GameLobby build or game library. You can join this party in your browser, at ${host}.`
const cutOff = 'This invitation is incomplete. Ask your friend for the whole link.'
/** An invitation of the kind this page takes, that lost a part of its secret on the way. */
const isCutOff = (hash: string, guest: boolean) => guest ? /^#guest\b/.test(hash) && !guestLink(hash) : /^#join\b/.test(hash) && !codeIn(hash)
/** A round cannot be joined again, so the browser asks before a stray reload or Back leaves it. */
const askToStay = (event: BeforeUnloadEvent) => event.preventDefault()

const pauseKey = 'gamelobby-paused'
/** Belongs to one tab or window. Survives a reload, also one after the browser itself gave up. Without storage it lasts as long as the page. */
function readPause(): string {
  try { return sessionStorage.getItem(pauseKey) ?? '' } catch { return '' }
}
function keepPause(gameId: string) {
  try { gameId ? sessionStorage.setItem(pauseKey, gameId) : sessionStorage.removeItem(pauseKey) } catch { /* The page still knows. */ }
}

const historyOff = 'History is off. You can turn it on in History.'
const unreadable = 'Some of what was saved on this computer could not be read.'

/** Long enough for the host to answer. After that its word counts. */
const editWindow = 2000
const reloadWindow = 5000
const badName = 'Choose a name with 1 to 24 visible characters.'

/** A second copy of the map can have different rules. */
const sameRound = (a: Room, b: Room) => a.queue[0]?.id === b.queue[0]?.id &&
  a.gameId === b.gameId && a.mapId === b.mapId && a.modeId === b.modeId

export const choice = (gameId: string, mapId: string) => gameId + '/' + mapId
/** What a round taught about the download behind it. It outlives one that stops. */
interface Pace {
  round: string
  /** The choice that follows. */
  next: string
  /** The line has to stay free for the rest of this round. */
  strained: boolean
  /** Failures and successes the inventory has yet to confirm. */
  tried: Set<string>
  /** The game of this round loads here or still has to, maybe a second time to watch it. That can push other files out, so what is here has to be checked after it. */
  loads: boolean
  /** Check after launch and after a download displaces other files. */
  checking: boolean
}
/** What plays after this round. A rotation of one map comes back to that map, and a late visitor does not have it yet. */
export const upcoming = (room: Room, selfId: string) => room.queue[1] ?? (room.publicServer?.waiting.includes(selfId) ? room.queue[0] : undefined)
/** Whether this player is at the round that runs, to play or to watch. Until they leave it the lobby is no more than a bar above the game. */
export const playsIn = (room: Room | null, selfId: string): room is Room & { match: NonNullable<Room['match']> } => !!room?.match && room.phase !== 'lobby' && (room.seats.includes(selfId) || room.spectators.includes(selfId))
/** Whether what somebody removed, a map, a game or everything, holds this choice. */
const takes = (removed: string, chosen: string) => !!removed && (removed === '*' || `${chosen}/`.startsWith(`${removed}/`))
/** Whether a download ends with the files of the next round here. */
const brings = ({ gameId, mapId, all }: Pick<NonNullable<State['saving']>, 'gameId' | 'mapId' | 'all'>, room: Room) =>
  gameId === room.gameId && !!room.mapId && (mapId === room.mapId || !!all?.includes(room.mapId))
/** How far this map is in a download that brings it. Of one that came already, the next look at the files tells whether it is still here. */
function arriving({ all, current }: NonNullable<State['saving']>, mapId: string): DownloadStatus | null {
  const { index, progress } = current!, before = all ? all.indexOf(mapId) - index : 0
  return before > 0 ? 'missing' : before < 0 ? null : { percent: Math.round(progress * 100) }
}

/** Holds what the interface shows and turns its actions into room commands. */
export class Lobby {
  state: State
  private connection?: Connection
  /** The visit of the whole party that this player goes along with, until they are back. */
  private trip?: VisitInvitation
  /** Every invitation starts one attempt, however often it arrives. */
  private readonly used = new WeakSet<VisitInvitation>()
  /** What this player last chose for a visit of the party. It holds through a lost connection, until the party knows it. Due: the party has to hear
   *  it even if it seems to know, because an older answer can still be on its way, and every answer brings its own invitation.
   *  Heard: what the party says about it is no longer about the answer before it. */
  private chosen?: { id: string; choice: ProposalAnswer['choice']; due: boolean; heard?: boolean }
  /** This player gives up their place in the party to visit a server alone, and wants it back after that. */
  private stood: false | 'asked' | 'free' = false
  /** What the party heard over this connection, so it hears that once. */
  private readonly heard = new Set<string>()
  /** The party, while `connection` is the server this player visits. */
  private party?: Connection
  /** The server, until it lets this player in. */
  private next?: Connection
  private frame?: ReturnType<typeof mountGame>
  /** The room as the server last described it, before local edits. */
  private confirmed: Room | null = null
  /** Own edits the room may not hold yet. An answer to an older edit must not undo a newer one. */
  private edits = new Map<string, Edit>()
  /** The room holds this device's name and choices. */
  private synced = false
  /** Counts entries, so an answer to an abandoned one is ignored. */
  private attempt = 0
  /** The attempt whose invitation the app is still checking. */
  private checking = -1
  /** What the player pressed Join with, until there is a seat or an end. The host hears nothing else, also when it is asked again. */
  private entry?: Entry
  private again?: ReturnType<typeof setTimeout>
  private leaving = false
  private slow?: ReturnType<typeof setTimeout>
  /** The match this device started playing and has not seen end. */
  private played = ''
  /** Why the last launch did not load here. It stays on this device. */
  private failure: LoadFailure | null = null
  /** This player pressed Launch and the party has not answered. After a lost connection its next word settles it. */
  private launching: 'no' | 'sent' | 'unsettled' = 'no'
  private download?: AbortController
  /** The player saw that this browser keeps nothing. Forgotten as soon as it keeps something. */
  private warned = false
  /** A round was lost for good, so no later change makes up for the warning. */
  private roundLost = false
  /** Somebody was here before this page opened. Undefined until storage lets this window look for the first time. */
  private known?: boolean
  private readonly pending = new Pending()
  /** What this window last found in storage or stored there, if it ever could. */
  private seen?: Profile
  /** Storage was blocked when this window last looked, so it can have missed what another one stored. */
  private blind = false
  /** Switched off here, but this browser could not save that. */
  private optedOut = false
  private readonly windows = new BroadcastChannel('gamelobby.files')
  /** Where friends reach the host this page is connected to. */
  private hostOrigin = location.origin
  /** It knows nothing of a party, and the party nothing of it. */
  readonly account: Account | null

  /** A page from a relay passes the secret of its link, or an empty text when it has none. */
  constructor(catalog: Catalog, private readonly changed: () => void, private readonly link?: string, updated = false, private readonly directory?: string, accounts?: Client, codes?: CodeRoute) {
    const desktop = window.gamelobby ?? null
    const broken = isCutOff(location.hash, link !== undefined)
    // A broken link can arrive while the page starts. It replaces the one before it here too.
    const guest = link === undefined ? null : { host: location.host, used: !link || broken }
    const invited = guest ? '' : codeIn(location.hash)
    // A relay takes one-use links only. Anything else in its address means nothing.
    if (guest && location.hash || broken) history.replaceState(null, '', location.pathname)
    const older = takeOlder(catalog.games), rounds = loadRounds(), loaded = loadProfile(), stored = app?.trouble ? 'damaged' : found()
    this.state = {
      catalog, page: invited || guest ? 'party' : 'games', view: firstView, section: 'general', places: {}, origin: null, before: {}, profile: loaded, rounds, recording: keepsHistory(), cleared: false, unsaved: false, link: 'offline', room: null, due: null, counted: '', selfId: '', invited, waiting: false, pasted: '',
      inviteUrl: '', hosting: false, problem: updated ? 'GameLobby was updated. Press Join party again.' : broken ? cutOff : app?.trouble ? unreadable : older ? historyOff : '', offer: '', progress: 0, preparation: null, started: false, prepared: false, raw: {}, ahead: null, saving: null, cores: [], kept: {}, keptBytes: null, fleeting: false, ready: '', files: 0, interrupted: null, paused: readPause(), held: false, desktop, sharing: null, network: '', guide: null, documents: noDocuments, servers: directory ? { gameId: '', list: null, looking: false, problem: '', filters: anyServer } : null, internet: null, created: false, guest, elsewhere: '', going: null, stranded: '', home: null, account: null
    }
    // Also when the app could not read what there was.
    if (stored === 'damaged') this.known = true
    this.seen = readProfile()
    this.blind = !this.seen
    this.state.profile = this.current(loaded)
    // Stored at once, because later a new player of Arena looks like an old one. What nobody could read stays as it is until the player changes something.
    if (stored !== 'damaged' && this.state.profile !== loaded) saveProfile(this.current)
    this.account = accounts ? createAccount(accounts, catalog.games, { read: () => this.state.profile, refresh: this.catchUp, write: this.take }, account => this.set({ account }), codes) : null
    this.state.account = this.account?.view() ?? null
    window.addEventListener('hashchange', () => {
      // On a server this is about the party that waits.
      const room = this.state.home?.room ?? this.state.room
      const own = room && !room.publicServer && !guest && this.hostOrigin === location.origin ? `#join=${room.code}` : location.pathname
      const elsewhere = guest ? guestLink(location.hash) : codeIn(location.hash)
      // Going to another invitation, or Back to an earlier one, stays within this page. The browser does not ask then.
      if (this.frame && elsewhere && elsewhere !== room?.code && !confirm('Leave this round?')) return history.replaceState(null, '', own)
      if (isCutOff(location.hash, !!guest)) {
        // Whatever was open before it is not what this link meant.
        if (room) history.replaceState(null, '', own)
        else this.leave()
        return this.set({ page: 'party', problem: cutOff, guest: guest && { ...guest, used: true } })
      }
      if (guest) {
        // The operator may have moved to another build since this page opened. Start with the page that is there now.
        const link = guestLink(location.hash)
        if (link) this.restart(link)
        else if (location.hash) history.replaceState(null, '', location.pathname)
        return
      }
      const code = codeIn(location.hash)
      // Back to the first page. That ends an invitation without a seat, also while it waits.
      if (!code && !room && this.state.invited) return this.leave()
      if (!code || code === room?.code) return
      this.depart()
      history.replaceState(null, '', `#join=${code}`)
      this.set({ invited: code, page: 'party' })
    })
    // A browser may keep this page for Back. It comes back at rest.
    window.addEventListener('pagehide', () => this.withdraw())
    // Another window of this browser. The history and what stays on this device are one and the same.
    window.addEventListener('storage', ({ key }) => {
      if (key === profileKey) this.takeOver()
      if (isHistory(key)) this.set({ rounds: loadRounds(), recording: !this.optedOut && keepsHistory() })
    })
    this.windows.onmessage = ({ data }) => {
      // Somebody wants the space of a game or a map back in another window. A download of the same would fill it again. A page from before this only says that something changed.
      const removed = typeof data === 'string' ? data : '', { saving } = this.state
      if (saving?.state === 'busy' && [saving.mapId ?? '', ...saving.all ?? []].some(mapId => takes(removed, choice(saving.gameId, mapId)))) this.cancelSaving()
      this.letGo(removed)
      this.set({ files: this.state.files + 1 })
      void this.takeStock()
    }
    if (desktop) {
      desktop.onSharing(sharing => this.setSharingState(sharing))
      void desktop.sharing().then(sharing => this.setSharingState(sharing))
      desktop.internet?.onChange(internet => this.set({ internet }))
      void desktop.internet?.state().then(internet => this.set({ internet }))
      desktop.setTheme(themeOf(this.state.profile))
    }
  }

  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    this.changed()
  }

  readonly show = (page: Page) => {
    this.moveOn()
    const { guide, documents, room, link } = this.state
    // In the library the guide told about every map, or about another game. Back in the party its own map and mode count again.
    const chosen = page === 'party' ? this.wanted(room) : null
    const reads = documents.open && shownIn(documents)?.kind === 'guide'
    this.set({ page, origin: null, counted: this.counted(room, page, link === 'online'), problem: '', cleared: false,
      ...chosen && guide && { guide: { ...guide, ...chosen } }, ...chosen && reads && { documents: attend(documents, chosen) } })
  }
  private counted(room: Room | null, page: Page, online: boolean) {
    const result = room?.result?.match.id ?? ''
    return page !== 'party' && (online && room?.advanceAt !== undefined || this.state.counted === result) ? result : ''
  }
  readonly browse = (view: Partial<View>) => this.set({ view: browsed(this.state.view, view) })
  /** Opens with the game the player asks for, or else the one that is closest to them. From the tab of a game there is a way back. */
  readonly showServers = (wanted?: string, fromTab = false) => {
    const { catalog: { games }, servers, room, rounds, profile, page } = this.state
    const gameId = wanted ?? (servers!.gameId || room?.gameId) ?? games.find(({ name }) => name === rounds[0]?.game)?.id ?? profile.favorites.find(id => findGame(this.state.catalog, id)) ?? games[0]!.id
    this.show('servers')
    if (fromTab) this.set({ origin: { gameId, page } })
    void this.findServers(gameId)
  }
  readonly filterServers = (filters: ServerFilters) => this.state.servers && this.set({ servers: { ...this.state.servers, filters } })
  private lookup?: AbortController
  /** Asks who runs an open server for a game. A later question replaces this one. */
  readonly findServers = async (gameId: string) => {
    const servers = this.state.servers!, same = servers.gameId === gameId
    this.lookup?.abort()
    const { signal } = this.lookup = new AbortController()
    const previous = same ? servers.list : null
    this.set({ servers: { gameId, list: previous, looking: true, problem: previous?.length ? servers.problem : '', filters: same ? servers.filters : { ...servers.filters, modeId: '' } } })
    const answer = await listServers(location.origin, this.state.catalog, { gameId }, signal)
    const problem = answer.ok ? '' : answer.reason
    if (signal.aborted || problem === 'cancelled') return
    const current = this.state.servers!
    const list = answer.ok ? answer.servers
      : problem === 'busy' || problem === 'unreachable' ? current.list : null
    this.set({ servers: { ...current, looking: false, list, problem } })
  }
  readonly turnTo = (section: SectionId, place?: string) =>
    this.set({ section, ...place !== undefined && { places: { ...this.state.places, [section]: place } } })
  /** To the controls of a game. From its tab there is a way back. */
  readonly tuneGame = (gameId: string, fromTab = false) => {
    const { page } = this.state
    this.show('settings')
    this.turnTo('controls', gameId)
    if (fromTab) this.set({ origin: { gameId, page } })
  }
  /** Back to the tab that led here, over the page it was on. The tab kept its place, and opens again if it closed since. */
  readonly returnToTab = () => {
    const { origin } = this.state
    if (!origin) return
    this.show(origin.page)
    const key = keyOf({ kind: 'game', id: origin.gameId })
    this.openDocument(this.state.documents.tabs.find(tab => keyOf(tab) === key) ?? { kind: 'game', id: origin.gameId })
  }
  readonly favor = (gameId: string, on: boolean) => this.change(profile => {
    const others = profile.favorites.filter(id => id !== gameId)
    return { ...profile, favorites: on ? [...others, gameId] : others }
  })

  /** Closes or opens a section of the first page. */
  readonly fold = (section: string, closed: boolean) => this.change(profile => {
    const others = (profile.folded ?? []).filter(id => id !== section)
    return { ...profile, folded: closed ? [...others, section] : others }
  })

  /** Shows a game or its guide in the lobby, in the tab it has or in a new one. */
  readonly openDocument = (doc: Doc) => this.set({ documents: open(this.state.documents, doc) })
  readonly showDocument = (key: string) => this.set({ documents: show(this.state.documents, key) })
  readonly closeDocument = (key: string) => this.set({ documents: close(this.state.documents, key) })
  /** To a place in the row, counted from 0. */
  readonly moveDocument = (key: string, to: number) => this.set({ documents: move(this.state.documents, key, to) })
  /** Where they show from now on, and how wide the panel is. This device remembers it. */
  readonly placeDocuments = (layout: Layout) => this.change(profile => ({ ...profile, documents: fitLayout({ ...profile.documents, ...layout }) }))
  /** The tabs stay for the next time. */
  readonly hideDocuments = () => this.set({ documents: { ...this.state.documents, open: false } })

  /** One window holds the guide. Once it is there, every guide opens in it. Without it a round has a panel, and the lobby a tab. */
  readonly openGuide = (gameId: string, mapId?: string) => {
    const { guide, room, selfId } = this.state, last = guide?.page, page = last?.closed ? undefined : last
    if (!page && !playsIn(room, selfId)) return this.openDocument({ kind: 'guide', id: gameId, map: mapId })
    // The same one only comes forward.
    const opened = (guide?.opened ?? 0) + (guide?.gameId === gameId && guide.mapId === mapId ? 0 : 1)
    this.set({ guide: { gameId, mapId, opened, page } })
    // Before the other window comes forward, so a running game has the keyboard when the player returns.
    if (page && this.state.room?.phase === 'playing') {
      focusGame()
      // Firefox refuses while it handles a key.
      setTimeout(focusGame)
    }
    page?.focus()
    if (page) this.state.desktop?.showGuide()
  }
  readonly closeGuide = () => this.set({ guide: null })
  /** Only right after a press, or the browser blocks it. The player goes on reading at the same place. */
  readonly detachGuide = (place: number) => {
    const page = openGuidePage(page => {
      const { guide } = this.state
      // A panel can be open again by the time this window tells that it closed.
      if (guide?.page === page) this.set({ guide: page.closed ? null : { ...guide } })
    })
    const { guide, documents } = this.state, tab = shownIn(documents)
    // A window that closed a moment ago is no panel. Its news can come after the next press.
    if (guide && !guide.page) return this.set({ guide: { ...guide, page: page ?? undefined, blocked: !page, place } })
    if (tab?.kind !== 'guide') return page?.close()
    // The guide leaves its tab, unless the browser refused.
    this.set(page ? { guide: { gameId: tab.id, mapId: tab.map, opened: tab.opened, page, place }, documents: close(documents, keyOf(tab)) }
      : { documents: { ...documents, tabs: documents.tabs.map(other => other === tab ? { ...tab, blocked: true } : other) } })
  }
  /** What the party plays, when this page knows that game. */
  private wanted(room: Room | null) {
    return room?.gameId && room.mapId && findGame(this.state.catalog, room.gameId) ? { gameId: room.gameId, mapId: room.mapId } : null
  }
  /** What the player reads goes along with the party. The documents belong to the lobby, so a round takes only the guide that is in view, as the panel beside it. When the round does not begin, that is a tab again. */
  private turnDocuments(before: Room | null, room: Room): Pick<State, 'guide' | 'documents'> {
    const { documents, selfId } = this.state, guide = this.turnGuide(before, room), playing = playsIn(room, selfId), played = playsIn(before, selfId)
    const { gameId, mapId, phase } = room, chosen = this.wanted(room)
    if (playing) {
      const tab = documents.open && shownIn(documents)
      const reads = tab && tab.kind === 'guide' && phase === 'loading' && !played && !guide && chosen
      return { guide: reads ? { ...reads, opened: tab.id === gameId ? tab.opened : 0 } : guide, documents: { ...documents, open: false } }
    }
    const ended = played && !!guide && !guide.page
    const tabs = !chosen || before?.gameId === gameId && before?.mapId === mapId ? documents : follow(documents, before, chosen)
    return { guide: ended ? null : guide, documents: ended && chosen && before?.phase === 'loading' ? attend(tabs, chosen) : tabs }
  }
  /** It goes along with the choice of the party. When play starts, a panel makes room for the game. A panel belongs to one round, so none comes along from another party or server. */
  private turnGuide(before: Room | null, room: Room): Guide | null {
    const { guide, selfId } = this.state, { gameId, mapId, phase, seats } = room
    if (!guide || !guide.page && (!playsIn(before, selfId) || phase === 'playing' && before.phase === 'loading' && seats.includes(selfId))) return null
    // Whoever lost the connection can come back to a later round without having seen the lobby between the two.
    if (!guide.page && playsIn(before, selfId) && playsIn(room, selfId) && before.match.id !== room.match.id) return null
    if (!gameId) return guide
    const same = !!before && before.gameId === gameId && before.mapId === mapId && (before.phase !== 'lobby' || phase === 'lobby')
    return same ? guide : { ...guide, gameId, mapId }
  }

  readonly dismiss = () => {
    this.moveOn()
    this.set({ problem: '' })
  }
  readonly forgetInvitation = () => this.leave()

  /** Another name needs another press on Join, from the first letter on. An answer that is on its way still counts, because a one-use link may be spent. */
  readonly renaming = (name: string) => {
    // A letter that found no room changed nothing.
    if (name === this.state.profile.name) return
    if (this.state.waiting) this.withdraw()
    else if (this.entry) this.entry.edited = true
  }
  readonly remember = (patch: Partial<Profile>) => {
    // Another window may have saved a name since. One that stays the same here does not replace it.
    if (patch.name === this.state.profile.name) return
    if (patch.name !== undefined) this.renaming(patch.name)
    this.change(profile => ({ ...profile, ...patch }))
    if (patch.theme) this.state.desktop?.setTheme(themeOf(this.state.profile))
    if (patch.ahead !== undefined) this.prepare(this.confirmed)
  }

  /** The app draws the buttons of its window in the bar at the top of the page. */
  readonly setBar = (height: number) => this.state.desktop?.setBar(height)

  /** What is stored, with who played Arena before it changed. Somebody who was new stays so, also when another window or the browser removes all of it. */
  private readonly marked = (stored: Profile) => {
    const now = this.known === undefined && readProfile()
    if (now) this.known = now.games.arena?.aim ? now.games.arena.aim === 'old' : found() !== 'nothing' || loadRounds().some(({ game }) => game === 'Arena')
    return markPlayer(stored, !!this.known)
  }
  /** With what this window could not store yet. */
  private readonly current = (stored: Profile) => this.pending.onto(this.marked(stored))

  /** What shows here changes in any case. Only this window's own changes reach storage, not the rest of its view. An `answer` is about what
   *  shows, so it changes nothing that is not like that in storage. */
  private change(change: (profile: Profile) => Profile, answer = false) {
    const { profile: shown } = this.state
    let found: Profile | undefined, newer = false
    // The player knows that something waits. Without that, a dismissed warning was about something else, such as a round.
    const told = () => this.warned && !this.pending.empty
    let quiet = told()
    const edit = (stored: Profile, unsure = false) => {
      const before = this.current(stored), from = answer ? shown : before, to = change(from)
      this.pending.add(edited(from, to, before), to, stored, unsure)
      return this.current(stored)
    }
    const kept = saveProfile(stored => {
      found = stored
      newer = this.pending.settle(stored)
      quiet = told()
      return this.seen = edit(stored)
    })
    if (!found) edit(this.seen ?? shown, !this.seen && !answer)
    else {
      newer ||= this.blind
      if (!kept) this.seen = found
    }
    this.blind = !found
    if (kept) this.pending.clear()
    this.set({ profile: change(shown) })
    this.saved(kept || !!found && this.pending.empty, false, quiet)
    this.account?.changed()
    // Something that shows here is not what counts any more.
    if (newer) this.takeOver()
  }
  /** What the player chose to take from their account. It reaches the party and a running game like a choice made here. */
  private readonly take = (change: (profile: Profile) => Profile) => {
    // Another window can be another player, so its choice of what others see differs from the one this player answered about. That one stays stored.
    this.change(change, true)
    this.state.desktop?.setTheme(themeOf(this.state.profile))
    this.retune()
    if (this.confirmed?.phase === 'lobby') this.sync(this.confirmed)
  }

  /** A change that is kept takes along every one before it. */
  private saved(kept: boolean, round = false, quiet = this.warned) {
    if (round && !kept) this.roundLost = true
    if (!kept) {
      if (!quiet) this.set({ unsaved: true })
      return
    }
    this.warned = false
    if (!round && !this.roundLost && this.state.unsaved) this.set({ unsaved: false })
  }

  readonly dismissUnsaved = () => {
    this.warned = true
    this.roundLost = false
    this.set({ unsaved: false })
  }

  readonly keepHistory = (on: boolean) => {
    const kept = keepHistory(on)
    if (kept && !on) this.warned = false
    // Without a saved choice, off is the one that holds.
    this.optedOut = !kept && (this.optedOut || !on)
    this.told()
    this.set({ recording: !this.optedOut && keepsHistory(), offer: '', problem: kept ? ''
      : on ? `The history could not be switched on, because this ${app ? 'computer' : 'browser'} refuses to save it.`
      : 'This choice could not be saved. The history stays off until you close this window.' })
  }

  /** Goes on while the player looks elsewhere. The launch of another game ends it, because that needs the connection more. */
  /** One for the party ends when the player leaves it, or it goes on with another game. A new download ends an earlier one. */
  readonly saveGame = (gameId: string, mapId?: string, party = !!mapId, auto = false) => this.save({ gameId, mapId, party, auto }, [mapId])
  /** The game with every map that is not here yet, one after the other. */
  readonly saveAll = (gameId: string) => {
    const maps = findGame(this.state.catalog, gameId)?.maps.map(map => map.id).filter(id => !this.state.kept[gameId]?.maps.includes(id)) ?? []
    return this.save({ gameId, all: maps, party: false }, maps)
  }
  private async save(wanted: Pick<NonNullable<State['saving']>, 'gameId' | 'mapId' | 'all' | 'party' | 'auto'>, maps: (string | undefined)[]) {
    const { gameId } = wanted
    if (!wanted.auto) for (const mapId of maps) this.gone.delete(choice(gameId, mapId ?? ''))
    const download = this.download = new AbortController()
    const show = (saving: State['saving']) => {
      if (this.download !== download) return
      this.set({ saving })
      this.report()
    }
    show({ ...wanted, progress: 0, current: { index: 0, progress: 0 }, state: 'busy' })
    let at: string | undefined
    try {
      for (const [done, mapId] of maps.entries()) {
        at = mapId
        await saveCore(gameId, download.signal, progress => show({ ...wanted, progress: (done + progress) / maps.length, current: { index: done, progress }, state: 'busy' }), mapId)
        // Known from here on, whatever becomes of the next look at the files.
        this.filesChanged([...this.state.cores, gameId], mapId && choice(gameId, mapId))
        if (done === maps.length - 1) show(wanted.all && await this.lost(gameId) ? { ...wanted, progress: 0, state: 'failed', full: true } : null)
      }
      if (this.download !== download) return
      const { room, saving } = this.state, { after } = this
      this.after = ''
      // What did not fit here needs a word first.
      if (!saving && after && after === choice(room?.gameId ?? '', room?.mapId ?? '')) this.fetchRound()
    } catch (error) {
      if (this.download === download) this.after = ''
      // Without the game itself, no map is to blame. After a reload the files that are here tell whether the game is.
      const { cores, kept } = this.state, blamed = wanted.all && (cores.includes(gameId) || kept[gameId]?.core) ? at : undefined
      show((error as Error).name === 'AbortError' ? null : { ...wanted, progress: 0, state: 'failed', outdated: error instanceof VerificationError, at: blamed })
      this.filesChanged()
    }
    // The next round may have waited for this one.
    if (this.download === download) this.prepare(this.confirmed)
  }
  /** Without storage of its own a browser keeps files in memory, where a late map can push out an early one. */
  private async lost(gameId: string): Promise<boolean> {
    const kept = await packageInventory().catch(() => null)
    return !!kept && !this.complete(gameId, kept) && !(await inventory()).persistent
  }
  private complete(gameId: string, kept: State['kept']): boolean {
    return !!findGame(this.state.catalog, gameId)?.maps.every(({ id }) => kept[gameId]?.maps.includes(id))
  }
  readonly cancelSaving = () => {
    this.after = ''
    this.download?.abort()
  }

  /** On another map the game itself still comes, since the player asked for it. The new map waits for a new press. */
  private keepSaving(room: Room | null) {
    const { saving, cores } = this.state
    if (this.after !== choice(room?.gameId ?? '', room?.mapId ?? '')) this.after = ''
    if (!saving?.party) return
    if (room?.gameId === saving.gameId) {
      if (!saving.mapId || saving.mapId === room.mapId) return
      if (saving.state === 'busy' && !cores.includes(saving.gameId)) return void this.saveGame(saving.gameId, undefined, true, saving.auto)
    }
    this.cancelSaving()
    this.set({ saving: null })
  }

  private behind?: { choice: string; rate: number; evictions: number; controller: AbortController }
  private pace?: Pace
  /** A launch download can already be slowing the line when the round starts. */
  private bestPing = Infinity
  get preloadPaused() { return !!this.pace?.strained }
  /** Choices in the queue whose files somebody took away. They come back with a press. */
  private readonly gone = new Set<string>()
  /** Downloads the next round of the queue while this one runs. Nobody plays in the lobby, so what is not here by then comes at full speed. Only for who plays or watches. */
  private prepare(room: Room | null) {
    const { desktop, profile, link, selfId, kept, saving } = this.state, queue = room?.queue.map(item => choice(item.gameId, item.mapId)) ?? []
    const ping = room?.ping?.[selfId] ?? null
    if (!room) this.bestPing = Infinity
    else if (ping !== null && link === 'online') this.bestPing = Math.min(this.bestPing, ping)
    for (const chosen of this.gone) if (!queue.includes(chosen)) this.gone.delete(chosen)
    const along = !!room && [...room.seats, ...room.spectators, ...room.publicServer?.waiting ?? []].includes(selfId)
    if (room && !along) {
      this.after = ''
      if (saving?.state === 'busy' && saving.auto) this.cancelSaving()
    }
    if (room?.phase !== 'playing' || !room.match || desktop) {
      const next = this.pace?.next
      this.stopBehind()
      // The round ended while its game still loaded here. Those files can have displaced others too.
      if (room?.phase === 'lobby' && this.pace?.loads && Object.keys(kept).length) this.recheck(this.pace, true)
      // The room needs a fresh answer even if this player will not download the map.
      if (room?.phase === 'lobby' && this.pace?.checking) return
      if (along && room.phase === 'lobby' && next && next === queue[0] && profile.ahead && !this.gone.has(next)) {
        this.fetchRound()
      }
      this.pace = undefined
      return
    }
    const { id } = room.match, next = upcoming(room, selfId), wanted = next ? choice(next.gameId, next.mapId) : ''
    const late = !!room.publicServer?.waiting.includes(selfId)
    const pace: Pace = this.pace = this.pace?.round === id ? this.pace : { round: id, next: '', strained: false, tried: new Set<string>(), loads: along, checking: false }
    pace.next = wanted
    // The game of this round goes first, also for somebody who watches or comes back. A late visitor has none.
    const running = late || this.frame?.matchId === id && this.state.started && !this.state.interrupted
    // Who waited can watch after all, and who came back loads it again.
    if (along && !running) pace.loads = true
    if (along && running && pace.loads && Object.keys(kept).length) this.recheck(pace, true)
    const eligible = along && running && !pace.checking && !!next && !!profile.ahead && saving?.state !== 'busy' &&
      !pace.tried.has(wanted) && !this.gone.has(wanted) && !kept[next.gameId]?.maps.includes(next.mapId)
    if (!pace.strained && ((this.behind && link !== 'online') || (eligible && ping !== null && ping >= this.bestPing + 60))) {
      pace.strained = true
      this.changed()
    }
    const go = eligible && link === 'online' && ping !== null && !pace.strained
    if (go && this.behind?.choice === wanted && this.behind.rate === profile.ahead) return
    this.stopBehind()
    if (!go || pace.checking) return
    const { gameId, mapId } = next, own = this.behind = { choice: wanted, rate: profile.ahead, evictions: memoryEvictions, controller: new AbortController() }
    const show = (ahead: State['ahead']) => { if (this.behind === own) this.set({ ahead }) }
    show({ gameId, mapId, progress: 0 })
    void preload({ gameId, mapId }, own.rate, own.controller.signal, progress => show({ gameId, mapId, progress })).then(() => {
      pace.tried.add(wanted)
      this.filesChanged([...this.state.cores, gameId], wanted)
    }, error => {
      // One that made way for another download gets another turn.
      if ((error as Error).name !== 'AbortError') pace.tried.add(wanted)
    }).finally(() => { if (this.behind === own) this.stopBehind() })
  }
  private stopBehind() {
    if (!this.behind) return
    const displaced = memoryEvictions !== this.behind.evictions
    this.behind.controller.abort()
    this.behind = undefined
    this.set({ ahead: null })
    if (displaced && this.pace) this.recheck(this.pace)
  }
  private recheck(pace: Pace, loaded = false) {
    if (loaded) pace.loads = false
    pace.checking = true
    if (this.state.ready) this.set({ ready: '' })
    void this.look(++this.stock).catch(() => { /* Keep the last known inventory. */ })
  }
  /** Files that somebody takes away do not come back by themselves. */
  private letGo(removed: string) {
    for (const { gameId, mapId } of this.state.room?.queue ?? []) if (takes(removed, choice(gameId, mapId))) this.gone.add(choice(gameId, mapId))
    if (this.behind && takes(removed, this.behind.choice)) this.stopBehind()
    if (takes(removed, this.state.ready)) this.set({ ready: '' })
    if (takes(removed, this.after)) this.after = ''
  }

  /** What a look at the stored files found. Without the list of games, what was known stays. A change since then outdates it. */
  readonly found = (files: number, cores: string[] | null, chosen = '', remaining: number | null = null) => {
    let { saving, ready } = this.state
    if (files !== this.state.files) return
    if (remaining === 0) ready = chosen
    else if ((remaining && ready === chosen) || (cores && !cores.includes(ready.split('/')[0]!))) ready = ''
    // Another window may have finished what failed here.
    if (saving?.state === 'failed' && !saving.all && (saving.mapId ? ready === choice(saving.gameId, saving.mapId) : cores?.includes(saving.gameId))) saving = null
    this.set({ cores: cores ?? this.state.cores, ready, saving })
    const [gameId, mapId] = chosen.split('/')
    if (remaining && this.state.kept[gameId!]?.maps.includes(mapId!)) void this.takeStock()
    else this.report()
  }

  readonly clearFiles = async () => {
    let left: [] | undefined
    this.letGo('*')
    try {
      await clearPackageCache()
      left = []
    } finally {
      this.filesChanged(left, left && '', left && '*')
    }
  }

  /** Files that another game or map needs stay. */
  readonly removeFiles = async (gameId: string, mapId?: string) => {
    this.letGo(mapId ? choice(gameId, mapId) : gameId)
    try {
      await removePackage(gameId, mapId)
    } catch {
      // Some of them may be gone. The windows look again, and no download stops for it.
      this.filesChanged()
      return this.set({ problem: 'The files could not be removed. Close other GameLobby windows and try again, or clear all game files.' })
    }
    const { cores, ready } = this.state
    this.filesChanged(mapId ? cores : cores.filter(id => id !== gameId), ready.startsWith(gameId + '/') ? '' : ready, mapId ? choice(gameId, mapId) : gameId)
  }

  /** Tells the party whether this device has the files of the next round. It is said again only when the room holds something else. */
  private report() {
    const { link, room, selfId, desktop, saving, kept, keptBytes, ready } = this.state
    if (this.pace?.checking || link !== 'online' || room?.phase !== 'lobby' || !room.gameId || !room.mapId) return
    const { gameId, mapId, downloads } = room, told = downloads[selfId]
    const status: DownloadStatus | null = desktop || ready === choice(gameId, mapId) || kept[gameId]?.maps.includes(mapId) ? 'ready'
      : saving?.state === 'busy' && brings(saving, room) ? arriving(saving, mapId) : keptBytes === null ? null : 'missing'
    if (status && JSON.stringify(status) !== JSON.stringify(told)) this.send({ type: 'download', gameId, mapId, status })
  }

  /** Somebody who is ready wants to play, so the files come along. Only for the round they saw. */
  readonly readyUp = (ready: boolean, expected: string) => {
    const { room } = this.state
    if (!room || expected !== selectionKey(room, { type: 'ready-up', ready })) return
    this.send({ type: 'ready-up', ready, expected })
    this.after = ''
    if (ready) this.fetchRound()
  }
  /** The round that follows the download from the library that runs now. It holds once, until that one is cancelled or the party picks something else. */
  private after = ''
  /** A download from the library goes first. One for the party makes way, unless it brings this map. */
  private fetchRound() {
    const { room, desktop, kept, saving } = this.state
    if (desktop || room?.phase !== 'lobby' || !room.gameId || !room.mapId || kept[room.gameId]?.maps.includes(room.mapId)) return
    const here = saving?.state === 'busy' && brings(saving, room)
    if (saving?.state === 'busy' && !saving.party && !here) this.after = choice(room.gameId, room.mapId)
    else if (!here) void this.saveGame(room.gameId, room.mapId, true, true)
  }

  private stock = 0
  /** Looks at what this browser holds now. Without an answer, what was known stays. */
  readonly takeStock = async () => {
    const turn = ++this.stock
    try {
      await this.look(turn)
      // This also clears away what an older version left, and for that it can wait on the host.
      await packageInventory()
      await this.look(turn)
    } catch { /* The next look can do better. */ }
  }
  /** Asks only this browser, so no slow connection keeps an old answer on the page. */
  private async look(turn: number) {
    try {
      await this.readStock(turn)
    } finally {
      // Another lookup can supersede the one at launch, even as the party returns.
      if (turn === this.stock && this.pace?.checking) {
        this.pace.checking = false
        this.prepare(this.confirmed)
        this.report()
      }
    }
  }
  private async readStock(turn: number) {
    const kept = await heldPackages(), { bytes, persistent } = await inventory()
    if (turn !== this.stock) return
    // Once confirmed, kept prevents repeats and a later eviction can free the choice again.
    if (this.pace) for (const key of this.pace.tried) {
      const [game, map] = key.split('/')
      if (kept[game!]?.maps.includes(map!)) this.pace.tried.delete(key)
    }
    // Another window may have finished what failed here.
    const { saving } = this.state
    const done = saving?.state === 'failed' && (saving.mapId ? kept[saving.gameId]?.maps.includes(saving.mapId) : saving.all && this.complete(saving.gameId, kept))
    this.set({ kept, keptBytes: bytes, fleeting: !persistent, ...done && { saving: null } })
    this.report()
  }

  private filesChanged(cores = this.state.cores, ready = this.state.ready, removed = '') {
    this.set({ cores, ready, files: this.state.files + 1 })
    void this.takeStock()
    this.windows.postMessage(removed)
  }

  readonly clearRounds = async () => {
    const cleared = app ? await app.clearHistory() : clearRounds()
    // The app's cleaning takes this along, and it is no history.
    if (app) keepPause(this.state.paused)
    const rounds = loadRounds()
    this.set({ rounds, cleared, problem: cleared ? '' : !app || rounds.length ? 'The history could not be cleared. It is still on this device.'
      : 'Some old data could not be removed yet. Try again, or restart GameLobby.' })
  }

  /** The app records only after a choice, so it says once where that is. */
  private told(): boolean {
    if (!app || store.get(toldKey)) return true
    try { store.change({ [toldKey]: '1' }) } catch { /* The next result says it again. */ }
    return false
  }

  /** False when no host would accept the name. */
  readonly rename = (name: string): boolean => {
    if (!validName(name)) {
      this.set({ problem: badName })
      return false
    }
    this.remember({ name })
    // A waiting friend can still edit the local profile. The next lobby
    // state synchronizes it without changing the match roster.
    if (this.state.room?.phase === 'lobby' && !this.state.room.publicServer) this.send({ type: 'rename', name })
    return true
  }

  readonly send = (command: Command | VisitCommand) => this.connection?.send(command)

  /** The answers come together on the party page. */
  readonly propose = (server: ServerListing) => {
    // A server that this player is still joining alone would take them away from the others.
    if (!this.trip) this.turnBack()
    this.send({ type: 'propose', server })
    this.show('party')
  }

  /** Show the edit at once. An error restores what the server last confirmed. A field that was drawn for other rules comes too late:
   *  leaving the page can make it settle on what was typed. */
  readonly configure = (scope: Edit['scope'], id: string, value: Value, drawn?: Room) => {
    if (this.state.link !== 'online' || this.confirmed?.phase !== 'lobby' || drawn && !sameRound(drawn, this.confirmed)) return
    this.edits.set(scope + ' ' + id, { scope, id, value, until: performance.now() + editWindow })
    this.set({ room: this.edited(this.confirmed) })
    this.send({ type: 'setting', scope, id, value })
    // Without an answer the host's word returns by itself.
    setTimeout(() => { if (this.confirmed) this.set({ room: this.edited(this.confirmed) }) }, editWindow + 50)
  }

  private edited(room: Room): Room {
    const { chosen } = this, { proposal } = room, { selfId } = this.state
    if (chosen && proposal?.id === chosen.id && proposal.answers[selfId]?.choice !== chosen.choice) {
      const answer = chosen.choice === 'pass' ? { choice: chosen.choice } : { choice: chosen.choice, access: 'needed' as const }
      room = { ...room, proposal: { ...proposal, answers: { ...proposal.answers, [selfId]: answer } } }
    }
    // The server lets somebody in for one way there. Once that ended, the party may not know it yet.
    const plan = room.proposal, own = plan?.answers[selfId]
    if (plan && own && own.choice !== 'pass' && own.access === 'approved' && this.trip?.id !== plan.id) {
      room = { ...room, proposal: { ...plan, answers: { ...plan.answers, [selfId]: { ...own, access: 'needed' } } } }
    }
    for (const [key, { scope, id, value, until }] of this.edits) {
      if (until < performance.now()) this.edits.delete(key)
      else if (scope === 'player') {
        room = { ...room, players: room.players.map(player =>
          player.id === this.state.selfId ? { ...player, settings: { ...player.settings, [id]: value } } : player) }
      } else {
        const settings = scope === 'game' ? 'gameSettings' : 'mapSettings'
        room = { ...room, [settings]: { ...room[settings], [id]: value } }
      }
    }
    return room
  }

  /** What others see stays as it is here, because two windows can be two players of one party. */
  private stored(): Profile {
    const { profile: shown } = this.state, found = readProfile()
    // Blocked storage is no change. What shows here is what the player goes by.
    this.blind = !found
    if (!found) return shown
    this.seen = found
    const waited = !this.pending.empty
    this.pending.settle(found)
    // Nothing of this window waits any more. A warning that was dismissed has had its use too, so the next one shows again.
    if ((waited || this.state.unsaved) && this.pending.empty) this.saved(true)
    const now = this.current(found)
    const games = Object.fromEntries(Object.entries(now.games).map(([id, kept]) => [id, { ...kept, player: shown.games[id]?.player }]))
    return { ...now, name: shown.name, games }
  }
  /** Another window may have stored something just now, and the browser has not told this one yet. */
  private readonly catchUp = () => { if (JSON.stringify(this.stored()) !== JSON.stringify(this.state.profile)) this.takeOver() }
  private takeOver() {
    const { ahead } = this.state.profile
    this.set({ profile: this.stored() })
    this.retune()
    if (this.state.profile.ahead !== ahead) this.prepare(this.confirmed)
    this.account?.changed(true)
  }

  private revert(problem = '') {
    this.edits.clear()
    this.set({ room: this.confirmed && this.edited(this.confirmed), problem })
  }

  /** What others see of the player in a game. */
  readonly personalize = (gameId: string, id: string, value: Value) => {
    this.change(profile => {
      const stored = profile.games[gameId]
      return { ...profile, games: { ...profile.games, [gameId]: { ...stored, player: { ...stored?.player, [id]: value } } } }
    })
    if (this.state.room?.gameId === gameId) this.configure('player', id, value)
  }

  /** What stays on this device: choices for a game, for a kind of game or for the mouse. The game that runs hears it at once. */
  readonly setLocal = (place: string, choices: Choices) => this.edit(choose(this.state.catalog.games, place, choices))
  readonly edit = (edits: Edits) => {
    this.set({ before: Object.fromEntries(this.state.catalog.games.map(({ id }) => [id, this.localSettings(id)])) })
    this.change(profile => apply(profile, edits))
    this.retune()
  }
  private retune() {
    const { room } = this.state
    if (room?.gameId) this.frame?.setLocalSettings(this.localSettings(room.gameId))
  }

  private playerSettings(gameId: string): Settings {
    return fitSettings(findGame(this.state.catalog, gameId)?.playerSettings ?? [], this.state.profile.games[gameId]?.player)
  }

  /** What a game gets on this device, whoever decided it. */
  readonly localSettings = (gameId: string): Settings => valuesOf(findHeld(this.state.catalog.games, gameId, this.state.profile))

  /** Without a game the party gathers first and chooses together. */
  readonly create = (gameId?: string, mapId?: string) => {
    const name = this.state.profile.name.trim()
    this.turnBack()
    this.entry = undefined
    this.hostOrigin = location.origin
    this.connect({ type: 'create', name, ...gameId && { gameId, mapId, settings: this.playerSettings(gameId) } })
  }

  readonly join = async (text: string, spectator?: true) => {
    if (this.entry) return
    const { profile, desktop } = this.state
    if (guestLink(URL.parse(text.trim())?.hash ?? '')) return this.set({ problem: 'Open this link in your browser. It works once.' })
    const invitation = readInvitation(text)
    if (!invitation) return this.set({ problem: 'That is not an invitation. Paste the whole link.' })
    const { code, link } = invitation
    // A code alone does not say which computer hosts the party.
    if (desktop && !link) return this.set({ problem: 'A code alone is not enough here. Paste the whole link.' })
    // A browser opens the friend's own lobby. The app stays on its own files and only connects there.
    if (!desktop && link && link.origin !== location.origin) return location.assign(link)
    this.turnBack()
    this.entry = { text, name: profile.name.trim(), edited: false, tries: 0, spectator }
    return this.approach(this.entry)
  }

  private async approach(entry: Entry) {
    const { text, name } = entry
    const { desktop } = this.state
    const { code, link } = readInvitation(text)!
    let url: string | undefined
    const attempt = ++this.attempt
    this.hostOrigin = location.origin
    if (desktop && link && link.origin !== location.origin) {
      this.set({ link: 'connecting', problem: '', elsewhere: '' })
      this.checking = attempt
      // The way to the host opens anew with a good answer only, also when this one was fine a moment ago.
      void desktop.leaveHost()
      const host = await desktop.resolveInvite(text).catch(() => ({ ok: false, reason: 'invalid' } as const))
      if (attempt !== this.attempt) return
      this.checking = -1
      // The offer to open a browser is beside the invitation.
      if (!host.ok) return this.refuse({ page: 'party', elsewhere: host.reason === 'version' ? link.host : '', problem: {
        invalid: 'That link does not lead to a party.',
        unreachable: `No answer from ${link.host}. Check that you are on the same network and that your friend is still sharing.`,
        version: otherBuild(link.host)
      }[host.reason] })
      url = host.socketUrl
      this.hostOrigin = link.origin
    }
    this.connect({ type: 'join', name, code }, { url })
  }

  private refuse(patch: Partial<State>) {
    this.entry = undefined
    this.set({ link: 'offline', waiting: false, ...patch })
  }

  /** The round has no place for a friend who comes late, the party has. A one-use link stays good, and every try with it is a new admission. */
  private waitForRound(entry: Entry) {
    this.connection = undefined
    this.attempt++
    const waiting = entry.spectator ? 'watching' : this.state.waiting === 'unwatchable' ? 'unwatchable' : true
    this.set({ link: 'connecting', waiting })
    this.askLater(entry, askAgain(entry.tries++, !!this.state.guest))
  }
  private askLater(entry: Entry, delay: number) {
    clearTimeout(this.again)
    this.again = setTimeout(() => {
      this.again = undefined
      void (this.state.guest ? this.present(entry) : this.approach(entry))
    }, delay)
  }

  /** Whoever waits for a round to end can look at it meanwhile. */
  readonly watchRound = () => {
    const { entry } = this
    if (!entry || entry.spectator || this.state.waiting !== true) return
    entry.spectator = true
    this.set({ waiting: 'watching' })
    if (this.again) this.askLater(entry, 0)
  }

  readonly paste = (pasted: string) => {
    this.withdraw()
    this.set({ pasted })
  }

  /** Another page ends the check of an invitation. Someone who waits for a round may look around meanwhile. */
  private moveOn() {
    if (this.state.elsewhere || !this.state.waiting && this.checking === this.attempt) this.withdraw()
  }

  /** Ends whatever an invitation started: its check, a join without a seat yet, the wait for a round and the offer to open it in a browser.
   *  The app neither joins it nor talks about it, however late the answer comes. */
  readonly withdraw = () => {
    if (!this.state.elsewhere && !this.entry) return
    this.attempt++
    clearTimeout(this.again)
    this.connection?.close()
    this.connection = undefined
    void this.state.desktop?.leaveHost()
    this.refuse({ elsewhere: '', problem: '' })
  }

  /** Opens the invitation the app could not join. False if no browser came. */
  readonly openInvite = async () => {
    const { attempt } = this
    const opened = await this.state.desktop!.openInvite().catch(() => false)
    if (opened || attempt !== this.attempt) return true
    this.set({ problem: 'No browser opened. Copy the link and open it in one yourself.' })
    return false
  }

  /** This page is over and must not act on any link. All it can still do is ask for the next page. */
  private restart(link: string, updated = false) {
    this.leave()
    this.leaving = true
    passLink(link, updated)
    this.reload()
  }
  private reload() {
    const { guest } = this.state
    this.set({ link: 'connecting', problem: '', guest: guest && { ...guest, used: false } })
    location.reload()
    // The new page is slow, or the browser dropped it.
    clearTimeout(this.slow)
    this.slow = setTimeout(() => this.set({ link: 'offline', problem: 'The new page is taking long. Wait a little, or press Join party to try again.' }), reloadWindow)
  }
  /** Also true for a new link that is in the address before the browser reports it. */
  private replaced = () => this.leaving || !!guestLink(location.hash)

  /** Joins with a one-use link. The relay shows its games only after it accepts the link, which stays good until there is a seat. */
  readonly enter = async (spectator?: true) => {
    if (this.leaving && this.state.link === 'offline') return this.reload()
    if (this.entry || this.replaced()) return
    this.turnBack()
    this.entry = { text: '', name: this.state.profile.name.trim(), edited: false, tries: 0, spectator }
    return this.present(this.entry)
  }

  private async present(entry: Entry) {
    const { name } = entry
    if (this.replaced()) return
    const attempt = ++this.attempt
    this.connection?.close()
    this.set({ link: 'connecting', problem: '' })
    const answer = await redeem(this.link ?? '')
    if (attempt !== this.attempt || this.replaced()) return
    if (!answer.ok) {
      // The operator updated since this page opened. The link is still good, so begin again with it.
      if (answer.reason === 'version') return this.restart(this.link!, true)
      // The last try may not be over there yet.
      if (answer.reason === 'busy' && this.state.waiting) return this.waitForRound(entry)
      const { guest } = this.state
      const over = answer.reason === 'used' || answer.reason === 'expired'
      return this.refuse({ problem: refusals[answer.reason], guest: guest && { ...guest, used: over } })
    }
    const found = await fetchCatalog().catch(() => null)
    if (attempt !== this.attempt || this.replaced()) return
    if (!found?.catalog.revision) return this.refuse({ problem: refusals.offline })
    this.set({ catalog: found.catalog, documents: noDocuments, origin: null })
    this.connect({ type: 'join', name, code: answer.code }, { admission: answer.admission })
  }

  private connect(entry: Command, route: Exclude<Parameters<typeof connectRoom>[2], string> = {}) {
    const { url } = route
    this.attempt++
    this.connection?.close()
    // Ends the search for a friend that this entry replaces.
    if (!url) void this.state.desktop?.leaveHost()
    this.set({ link: 'connecting', problem: '', elsewhere: '', hosting: !!this.state.desktop && !url, created: entry.type === 'create' })
    const own: Connection = this.connection = connectRoom(this.state.catalog, {
      onOpen: () => {
        if (this.party === own) return
        if (!this.confirmed) {
          if (entry.type !== 'join') return this.send(entry)
          // Watch can change the request until the socket is ready. Once sent, the host may
          // already have given us a seat, even if the answer has not reached this page.
          if (this.state.waiting === true) this.set({ waiting: 'joining' })
          return this.send({ ...entry, spectator: this.entry?.spectator })
        }
        this.set({ link: 'online' })
        this.inform()
      },
      onReconnecting: () => {
        if (this.party !== own) return this.interrupt()
        this.heard.clear()
        this.set({ home: { ...this.state.home!, link: 'reconnecting' } })
      },
      onEvent: event => this.party === own ? this.hearHome(event) : this.receive(event),
      onVisit: invitation => this.go({ invitation }),
      onClose: (reason, cause) => {
        if (this.party === own) return this.loseHome('Your party has ended.')
        const { guest } = this.state
        // Sharing is over, also for a link that never got a seat.
        if (guest && cause) this.set({ guest: { ...guest, used: true } })
        // A used link leads nowhere, so do not advise to open it again.
        this.end(guest?.used && !cause ? 'The connection to the party was lost.' : reason)
      }
    }, route)
  }

  /** Nothing reaches the host now, and what was on its way may be lost. */
  private interrupt() {
    this.synced = false
    this.heard.clear()
    // The invitation that this answer waited for does not come any more.
    if (this.chosen && this.chosen.choice !== 'pass' && this.chosen.id !== this.trip?.id) this.chosen.due = true
    if (this.launching === 'sent') this.launching = 'unsettled'
    this.revert()
    this.set({ link: 'reconnecting' })
    this.prepare(this.confirmed)
  }

  /** Goes to an open server alone. A party goes together, after `propose`. */
  readonly visit = (server: ServerListing, choice: 'play' | 'watch') => this.go({ server, choice, name: this.state.profile.name.trim() })

  private go(entry: VisitEntry) {
    const { confirmed } = this, trip = 'invitation' in entry ? entry.invitation : undefined
    // From a server the way to another one leads through the party.
    if (confirmed?.publicServer || trip && (this.used.has(trip) || this.chosen?.id === trip.id && this.chosen.choice === 'pass')) return
    const destination = 'server' in entry ? entry.server : [confirmed?.proposal, confirmed?.visiting].find(plan => plan?.id === trip!.id)?.server
    if (!destination) return
    // A party that did not let this player in yet would take their place on the server.
    if (!confirmed) this.abandon()
    this.turnBack()
    this.trip = trip
    if (trip) this.used.add(trip)
    // The party sends one for the last answer it heard.
    if (trip && this.chosen?.id === trip.id) this.chosen.heard = true
    const origin = this.directory!
    this.set({ going: { server: destination, access: '' }, stranded: '', problem: '' })
    const handlers: VisitHandlers = {
      // Only the operator this page knows gets to ask for a password.
      onAccess: url => {
        if (this.next !== server || !this.state.going) return
        this.set({ going: { ...this.state.going, access: url && URL.parse(url)?.origin === new URL(origin).origin ? url : '' } })
        this.heed()
      },
      onOpen: () => this.connection === server && this.set({ link: 'online' }),
      onReconnecting: () => this.connection === server && this.interrupt(),
      onEvent: event => {
        if (this.next === server && event.type === 'state') this.arrive(server)
        if (this.connection === server) this.receive(event)
        else if (this.next === server && event.type === 'error') {
          this.strand(event.message)
        }
      },
      onClose: reason => {
        if (this.connection === server) return this.end(reason)
        if (this.next !== server) return
        this.strand(reason)
      }
    }
    const server: Connection = this.next = connectVisit(origin, this.state.catalog, handlers, entry)
  }

  /** Another answer ends what the last one started. A new invitation follows if it needs one. */
  readonly answer = (id: string, choice: ProposalAnswer['choice']) => {
    if (this.trip?.id === id) this.turnBack()
    this.chosen = { id, choice, due: true }
    this.forgetRefusal()
    this.inform()
    if (this.confirmed) this.set({ room: this.edited(this.confirmed) })
  }

  /** The leader ends the visit for the whole party, from here or from the server. */
  readonly bringBack = () => {
    const { home, room } = this.state, { visiting } = (home?.room ?? room)!
    if (visiting) (this.party ?? this.connection)?.send({ type: 'back', id: visiting.id, all: true })
  }

  /** The player thought better of it while the server was still asking. The party hears it. */
  readonly stay = () => {
    const { trip } = this
    this.turnBack()
    if (trip) this.answer(trip.id, 'pass')
  }

  /** The server did not let the player in. That is no answer of theirs, so the party keeps the one they gave and they can try again. */
  private strand(problem: string, id = this.trip?.id ?? '') {
    this.turnBack()
    this.inform()
    this.refusal = problem
    this.set({ room: this.confirmed && this.edited(this.confirmed), stranded: id, problem })
  }
  /** The party can hear that the server refused this player before they do, or when they never do. A moment later they can try again in any case.
   *  A wrong password is a refusal too, so nothing ends while the operator still asks. */
  private heed() {
    const { chosen, confirmed } = this, { selfId, going, stranded } = this.state, proposal = confirmed?.proposal, own = proposal?.answers[selfId]
    const answer = chosen && chosen.id === proposal?.id ? chosen : undefined, current = !answer || !answer.due && answer.choice === own?.choice
    if (answer && current && own?.access !== 'refused') answer.heard = true
    // What the party heard about an earlier answer says nothing about this one.
    if (!proposal || own?.access !== 'refused' || !current || answer && !answer.heard || going?.access || stranded === proposal.id) {
      clearTimeout(this.refusing)
      this.refusing = undefined
      return
    }
    const over = () => this.strand('The server did not let you in.', proposal.id)
    if (!this.next) return over()
    this.refusing ??= setTimeout(over, 2000)
  }
  private refusing?: ReturnType<typeof setTimeout>
  private refusal = ''
  /** What kept the player out says nothing about another answer or another server. Other news stays. */
  private forgetRefusal() {
    const { stranded, problem } = this.state
    if (stranded) this.set({ stranded: '', problem: problem === this.refusal ? '' : problem })
  }

  /** Ends the way to a server. Nothing that still comes from there counts. */
  private turnBack() {
    clearTimeout(this.refusing)
    this.refusing = undefined
    // Closing a pending visit clears access synchronously. Its callback must see that this visit is over.
    const next = this.next
    this.next = undefined
    this.trip = undefined
    next?.close()
    if (this.state.going) this.set({ going: null })
  }

  /** Whether the party still counts on this player for the trip they are on. */
  private expects({ proposal, visiting }: Room, selfId: string) {
    const id = this.trip?.id, answer = proposal?.id === id && proposal?.answers[selfId]
    return answer ? answer.choice !== 'pass' : visiting?.id === id && !!visiting?.members.includes(selfId)
  }

  /** Tells the party what it does not know yet: that this player turned back from a visit or is not on it any more, and that they want their place back. */
  private inform() {
    const { confirmed } = this, { selfId, link } = this.state
    if (!confirmed || confirmed.publicServer || link !== 'online') return
    const { proposal, visiting, gameId } = confirmed, tell = (key: string, command: Parameters<Connection['send']>[0]) => {
      if (this.heard.has(key)) return
      this.heard.add(key)
      this.send(command)
    }
    const { chosen } = this
    if (chosen && proposal?.id === chosen.id && (chosen.due || proposal.answers[selfId]?.choice !== chosen.choice && !this.heard.has('answer'))) {
      const { id, choice } = chosen
      // It replaces the invitation that this player follows now.
      if (this.trip?.id === id) this.turnBack()
      chosen.due = false
      // The first reply can be a refusal. Only a retry of the same refused choice
      // needs a fresh invitation or an access change to distinguish the old reply.
      const prior = proposal.answers[selfId]
      chosen.heard = prior?.choice !== choice || prior.access !== 'refused'
      this.heard.add('answer')
      this.send({ type: 'answer', id, choice })
    }
    if (visiting?.members.includes(selfId) && visiting.id !== this.trip?.id) tell(visiting.id, { type: 'back', id: visiting.id })
    if (!this.stood || !gameId) return
    if (this.heard.delete('seat')) this.stood = false
    else tell('seat', { type: 'seat', seated: true, wait: true })
  }

  /** The server let this player in. A party goes on behind it. */
  private arrive(server: Connection) {
    const { selfId } = this.state
    this.next = undefined
    if (this.connection && this.confirmed) {
      const { seats, gameId } = this.confirmed
      // Whoever goes alone must not keep their friends waiting for a launch. A party that goes together has nobody left who waits.
      this.stood = !this.trip && !!gameId && seats.includes(selfId) && 'asked'
      this.heard.delete('seat')
      this.heard.delete('free')
      this.party = this.connection
      this.set({ home: { room: this.confirmed, selfId, link: this.state.link } })
      this.standUp()
    }
    this.forget()
    this.connection = server
    this.set({ going: null, room: null })
  }

  /** A lost connection may have taken the request along, so every new one asks again until the place is free. */
  private standUp() {
    const { room, selfId, link } = this.state.home!
    if (this.stood !== 'asked') return
    if (!room.seats.includes(selfId)) this.stood = 'free'
    else if (link === 'online' && !this.heard.has('free')) {
      this.heard.add('free')
      this.party!.send({ type: 'seat', seated: false })
    }
  }

  private hearHome(event: Event) {
    if (event.type === 'error') return event.code === 'removed' ? this.loseHome(event.message) : this.set({ problem: event.message })
    if (event.type !== 'state') return
    const { room, selfId } = event
    this.set({ home: { room, selfId, link: 'online' } })
    // The leader called it off or brought everyone back, or a round begins that counts on this player.
    if (this.trip && !this.expects(room, selfId) || room.match && room.seats.includes(selfId)) return this.leave()
    this.standUp()
  }

  /** Nobody has to leave the server for that. */
  private loseHome(why: string) {
    const code = this.state.home?.room.code
    this.party = undefined
    this.trip = undefined
    this.stood = false
    this.heard.clear()
    if (code && codeIn(location.hash) === code) history.replaceState(null, '', location.pathname)
    this.set({ home: null, problem: why + ' You are still on this server.' })
  }

  /** Back from a server to the party that waited. */
  private comeHome(problem: string) {
    const { room, selfId, link } = this.state.home!
    this.connection = this.party
    this.party = undefined
    this.trip = undefined
    this.forget()
    this.set({ home: null, room: null })
    this.receive({ type: 'state', selfId, room })
    if (link !== 'online') this.interrupt()
    this.set({ problem })
  }

  private receive(event: Event) {
    if (event.type === 'data') return this.frame?.deliver(event)
    if (event.type === 'error') {
      this.launching = 'no'
      if (!this.state.room && event.code === 'in-progress' && this.entry && !this.entry.edited) {
        // The current game cannot be watched. A refusal outside a round must never
        // turn a Watch into a request for a seat in the next game.
        if (this.entry.spectator) {
          this.entry.spectator = undefined
          this.set({ waiting: 'unwatchable' })
        }
        return this.waitForRound(this.entry)
      }
      if (!this.state.room) return this.end(entryProblems[event.code] ?? event.message)
      if (event.code === 'removed') return this.end(event.message)
      if (event.code === 'bad-name') this.remember({ name: this.self()?.name ?? '' })
      return this.revert(event.message)
    }
    const { room, selfId } = event
    const before = this.confirmed
    const entered = !before
    this.confirmed = room
    this.entry = undefined
    if (!before || !sameRound(before, room) || room.phase !== 'lobby') this.edits.clear()
    if (before?.gameId !== room.gameId || room.phase !== 'lobby') this.synced = false
    const { guest } = this.state
    // A reload still finds the party that waits.
    const code = codeIn(location.hash)
    // The player opened another invitation a moment ago. The browser tells this page about it next, and then it needs the address.
    if (code && code !== room.code && code !== this.state.invited && !(this.party && code === this.state.home?.room.code)) {
      // Nothing to do here.
    } else if (!before?.publicServer && room.publicServer && !this.party && code) {
      // The local owner can turn a party into a server without changing connections.
      history.replaceState(null, '', location.pathname)
    } else if (!room.publicServer && !guest && location.hash !== `#join=${room.code}` && this.hostOrigin === location.origin) {
      history.replaceState(null, '', `#join=${room.code}`)
    }
    const playing = room.phase !== 'lobby', { link } = this.state
    const page = entered || (playing && before.phase === 'lobby') ? 'party' : this.state.page
    this.set({ selfId })
    this.set({
      room: this.edited(room), page, counted: this.counted(room, page, true), due: room.advanceAt === undefined ? null : room.advanceAt === before?.advanceAt ? this.state.due : before && link === 'online' ? performance.now() + advanceDelay : null, ...this.turnDocuments(before, room), link: 'online', invited: '', waiting: false, pasted: '', guest: guest && { ...guest, used: true },
      inviteUrl: room.publicServer ? '' : this.inviteUrl(room.code),
      problem: before?.phase === 'loading' && before.seats.includes(selfId) && before.gameId && !playing && this.failure &&
        this.failure !== 'graphics' && before.mapId === room.mapId && before.gameId === room.gameId ? this.whyUnable(before.gameId, this.failure)
        : entered || before.phase !== room.phase ? '' : this.state.problem
    })
    if (![room.proposal?.id, room.visiting?.id].includes(this.state.stranded)) this.forgetRefusal()
    this.keepSaving(room)
    this.prepare(room)
    this.report()
    // A round brings its files along, and nobody looked before the party.
    if (!this.state.desktop && !playing && before?.phase !== 'lobby') void this.takeStock()
    this.record(room)
    // The leader called it off, or a round or a plan for everyone began and this player is in the party for that.
    if (this.next && (playing || (this.trip ? !this.expects(room, selfId) : room.proposal))) this.turnBack()
    this.inform()
    this.heed()
    if (!this.synced && room.phase === 'lobby') this.sync(room)
    this.follow(room, selfId)
  }

  /** A host who chose another map while this device was away has moved on, and so does the advice.
   *  The room only says who could not start. This player needs to know what to do about it. */
  private whyUnable(gameId: string, reason: Exclude<LoadFailure, 'graphics'>): string {
    const { catalog, desktop } = this.state
    return loadAdvice(findGame(catalog, gameId)?.name ?? 'The game', reason, !!desktop)
  }

  /** Only a round this device played. A party also shows its last result to someone who joins later or never got to start. */
  private record({ result }: Room) {
    if (!result || result.match.id !== this.played) return
    this.played = ''
    // Another window may have switched the history off a moment ago.
    if (this.optedOut || !keepsHistory()) return this.set({ offer: this.told() ? '' : result.match.id })
    const round = roundOf(this.state.catalog, result, this.state.selfId, Date.now())
    if (!round) return
    // Storage may have opened since the start. Who was here before is settled first, or this round would make a new player of Arena look like an old one.
    if (!app?.trouble && found() === 'nothing' && !this.pending.empty) this.change(profile => profile)
    // Where all of that does not fit, who was here still can. Without it the round is not worth what it would do.
    const told = app?.trouble || found() !== 'nothing' || saveProfile(this.marked), kept = told && addRound(round)
    if (kept) this.set({ rounds: loadRounds() })
    this.saved(kept, true)
  }

  private self = () => this.confirmed?.players.find(player => player.id === this.state.selfId)

  /** Only the room says which game it plays. Bring this device's choices for that one, whenever the room can take them. */
  private sync(room: Room) {
    // During a reconnect the room on screen is the last one we heard. A local
    // choice still goes into the profile, ready for the first live room.
    if (this.state.link !== 'online') return
    this.synced = true
    // With what is on its way there, or the answer to that would undo a choice made since.
    const self = this.edited(room).players.find(player => player.id === this.state.selfId)
    const name = this.state.profile.name.trim()
    if (!room.publicServer && self && self.name !== name && validName(name)) this.send({ type: 'rename', name })
    if (!room.gameId) return
    for (const [id, value] of Object.entries(this.playerSettings(room.gameId))) {
      if (self?.settings[id] !== value) this.configure('player', id, value)
    }
  }

  /** Open, start or close the game to match the room. */
  private follow(room: Room, selfId: string) {
    const spectator = room.spectators.includes(selfId)
    const match = room.seats.includes(selfId) || spectator ? room.match : null
    if (this.frame && this.frame.matchId !== match?.id) this.closeGame()
    // The host who launched wants to play. A launch that was refused or never arrived says nothing.
    if (match?.hostId === selfId && this.launching !== 'no' && this.state.paused) this.allow()
    if (room.match || this.launching === 'unsettled') this.launching = 'no'
    const held = !!match && !this.frame && !!this.state.paused
    if (held !== this.state.held) this.set({ held })
    if (match && !this.frame && !held) {
      this.set({ progress: 0, preparation: null, started: false, prepared: false })
      this.failure = null
      this.state.desktop?.setPlaying(true, this.state.profile.fullscreen)
      // Electron closes a window without a word when a page objects, so the app never does.
      if (!this.state.desktop) window.addEventListener('beforeunload', askToStay)
      this.frame = mountGame(match, selfId, command => this.send(command), this.localSettings(match.gameId), {
        spectator,
        title: findMap(this.state.catalog, match)?.name,
        onReady: () => this.set({ prepared: true }),
        onStarted: () => {
          this.set({ started: true })
          // The next game made way while this one loaded for somebody who watches.
          this.prepare(this.confirmed)
        },
        onProgress: progress => this.set({ progress }),
        onPreparation: preparation => this.set({ preparation }),
        onInput: raw => this.set({ raw: { ...this.state.raw, [match.gameId]: raw } }),
        onLoadFailure: reason => {
          this.failure = reason
          if (reason === 'graphics') this.pause(match.gameId)
        },
        // The frame stays known, so the same round does not start here again.
        onInterrupted: reason => {
          this.state.desktop?.setPlaying(false, false)
          this.set({ interrupted: reason })
          if (reason === 'graphics') this.pause(match.gameId)
          this.prepare(this.confirmed)
        }
      })
    }
    if (match && room.phase === 'playing') {
      if (!spectator) this.played = match.id
      this.frame?.start()
    }
  }

  /** Only this device knows. In the party it looks like a player who is still loading, or who could not. */
  private pause(gameId: string) {
    keepPause(gameId)
    this.set({ paused: gameId })
  }

  /** The player lets games start here again, also the one the party is waiting with. */
  readonly resume = () => {
    this.allow()
    if (this.confirmed) this.follow(this.confirmed, this.state.selfId)
  }

  private allow() {
    keepPause('')
    this.set({ paused: '' })
  }

  readonly launch = (expected: string) => {
    // Who launches wants to play here.
    if (!this.trip) this.turnBack()
    this.launching = 'sent'
    this.send({ type: 'launch', expected })
  }

  private closeGame() {
    window.removeEventListener('beforeunload', askToStay)
    if (this.state.interrupted || this.state.prepared) this.set({ interrupted: null, started: false, prepared: false })
    this.frame?.dispose()
    this.frame = undefined
    this.state.desktop?.setPlaying(false, false)
  }

  readonly leave = () => {
    this.connection?.close()
    this.end('')
  }

  /** Leaves the server and the party that waits behind it. */
  private depart() {
    this.party?.close()
    this.party = undefined
    this.set({ home: null })
    this.leave()
  }

  /** Ends what has not led to a place in a party yet. */
  private abandon() {
    this.withdraw()
    this.attempt++
    this.connection?.close()
    this.connection = undefined
    if (this.state.link !== 'offline') this.refuse({ problem: '' })
  }

  /** What belongs to one room only. */
  private forget() {
    // The next room needs this profile even when neither room has a game yet.
    this.synced = false
    this.launching = 'no'
    this.confirmed = null
    this.played = ''
    this.edits.clear()
    this.keepSaving(null)
    this.prepare(null)
    this.closeGame()
  }

  private end(problem: string) {
    if (this.party) return this.comeHome(problem)
    this.chosen = undefined
    this.stood = false
    this.heard.clear()
    this.attempt++
    clearTimeout(this.again)
    this.entry = undefined
    this.connection = undefined
    this.turnBack()
    // Who came from the list of servers goes back there when theirs is over. Nobody invited them, so there is nothing to try again.
    const { confirmed } = this, { servers, selfId } = this.state, away = problem && servers && confirmed?.publicServer && confirmed.hostId !== selfId ? servers.gameId || confirmed.gameId : ''
    this.forget()
    if (this.hostOrigin !== location.origin || this.state.link === 'connecting') void this.state.desktop?.leaveHost()
    if (this.state.internet && this.state.internet.state !== 'off') this.openInternet(false)
    // Keep a failed invitation in view so the player can try it again.
    const code = problem ? codeIn(location.hash) : ''
    if (!code) history.replaceState(null, '', location.pathname)
    // What a guest had open belongs to the party behind the link. On this page nobody can start one of their own.
    this.set({ ...this.state.guest && { documents: noDocuments, origin: null }, link: 'offline', room: null, guide: this.state.guide?.page ? this.state.guide : null, held: false, selfId: '', invited: code, waiting: false, page: away ? 'servers' : problem ? 'party' : 'games', network: '', problem })
    if (away) void this.findServers(away)
  }

  private setSharingState(sharing: Sharing) {
    this.set({ sharing, ...!sharing.on && { network: '' } })
    if (this.state.room && !this.state.room.publicServer) this.set({ inviteUrl: this.inviteUrl(this.state.room.code) })
  }

  readonly chooseNetwork = (network: string) => {
    this.set({ network })
    if (this.state.room && !this.state.room.publicServer) this.set({ inviteUrl: this.inviteUrl(this.state.room.code) })
  }

  readonly share = async (on: boolean) => {
    const { desktop } = this.state
    if (desktop) this.setSharingState(await desktop.setSharing(on))
  }

  /** The answer arrives as a change of state. */
  readonly openInternet = (on: boolean) => {
    const { desktop, room, selfId } = this.state
    void desktop?.internet?.set(on && room && !room.publicServer ? { code: room.code, playerId: selfId } : null)
  }
  /** More time for a party that is still open. It never opens one again. */
  readonly renewInternet = () => void this.state.desktop?.internet?.renew()
  readonly copyInternetLink = async () => await this.state.desktop?.internet?.copyLink() ?? 'unreachable'

  /** Empty when no other computer can use a link yet. */
  private inviteUrl(code: string): string {
    const { desktop, sharing, network, guest } = this.state
    if (guest) return ''
    let origin = this.hostOrigin
    if (desktop && origin === location.origin) {
      // A network can go away. Then the best of the others takes over until it is back.
      const address = sharing?.networks?.find(other => other.subnet === network)?.address ?? sharing?.addresses[0]
      if (!sharing?.on || !sharing.port || !address) return ''
      origin = `http://${address}:${sharing.port}`
    }
    return `${origin}/#join=${code}`
  }
}
