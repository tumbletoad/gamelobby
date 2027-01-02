import type { InternetState } from '../relay/messages.ts'
import type { LanNetwork } from '../shared/addresses.ts'

export type Sharing = { on: boolean; addresses: string[]; port: number | null; error: string | null
  /** Only when this computer is on more than one network. The first one is the default. The names stay on this computer. */
  networks?: LanNetwork[] }
export type Theme = 'system' | 'light' | 'dark'
export type Resolved =
  | { ok: true; socketUrl: string; code: string }
  | { ok: false; reason: 'invalid' | 'unreachable' | 'version' }
/** Friends elsewhere, through a relay that somebody runs. The operator is a host name to show. */
export type Internet = InternetState & { operator: string }
export type Publisher = { code: string; playerId: string }

export type Entries = Record<string, string>
/** What the app remembers. Older says that the page may bring what its own address still holds. Trouble says that something was unreadable. */
export type Saved = { entries: Entries; history: boolean; older: boolean; trouble: boolean }

export interface DesktopBridge {
  platform: 'win32' | 'darwin' | 'linux'
  version: string
  /** Reach of the lobby on this computer. Addresses come best first. */
  sharing(): Promise<Sharing>
  setSharing(on: boolean): Promise<Sharing>
  onSharing(listener: (s: Sharing) => void): () => void
  /** Missing when this player has no relay. Then nothing about it exists. */
  internet?: {
    state(): Promise<Internet>
    /** Opens this party. Null ends it for the friends who came that way, not for the network at home. */
    set(party: Publisher | null): Promise<Internet>
    /** More time for a party that is open. Without one it does nothing. */
    renew(): Promise<void>
    /** Puts a new link for one friend on the clipboard. The page never sees it. */
    copyLink(): Promise<'copied' | 'busy' | 'unreachable'>
    onChange(listener: (state: Internet) => void): () => void
  }
  /** Success also lets the page open WebSockets to that host until leaveHost or a reload. */
  resolveInvite(text: string): Promise<Resolved>
  leaveHost(): Promise<void>
  /** Opens the last invitation in the system browser, only on a press and only if its host answered with another build. False if nothing opened. */
  openInvite(): Promise<boolean>
  copy(text: string): Promise<void>
  /** Kept by the app, whatever port the page is on. These answer at once, so a page that closes knows what was kept. Null when the app does not answer. */
  saved: {
    read(): Saved | null
    /** Null removes an entry. False when nothing was changed. */
    write(changes: Record<string, string | null>, takesOlder?: boolean): boolean
    keepHistory(on: boolean): boolean
    /** Also what earlier versions left behind under other ports. False when some may still be there. */
    clearHistory(): Promise<boolean>
  }
  /** Brings the window of the guide forward, if it is open. A page cannot do that here by itself. */
  showGuide(): void
  setTheme(theme: Theme): void
  /** The height of the bar at the top of the page, where the app draws the buttons of the window. */
  setBar(height: number): void
  setPlaying(playing: boolean, fullscreen: boolean): void
}

declare global { interface Window { gamelobby?: DesktopBridge } }
