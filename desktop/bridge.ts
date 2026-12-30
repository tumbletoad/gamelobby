import type { InternetState } from '../relay/messages.ts'

export type Sharing = { on: boolean; addresses: string[]; port: number | null; error: string | null }
export type Theme = 'system' | 'light' | 'dark'
export type Resolved =
  | { ok: true; socketUrl: string; code: string }
  | { ok: false; reason: 'invalid' | 'unreachable' | 'version' }
/** Friends elsewhere, through a relay that somebody runs. The operator is a host name to show. */
export type Internet = InternetState & { operator: string }
export type Publisher = { code: string; playerId: string }

export interface DesktopBridge {
  platform: 'win32' | 'darwin' | 'linux'
  version: string
  /** Reach of the lobby on this computer. Addresses come best first. */
  sharing(): Promise<Sharing>
  setSharing(on: boolean): Promise<Sharing>
  onSharing(listener: (s: Sharing) => void): () => void
  /** Null when this player has no relay. Then nothing about it shows. */
  internet(): Promise<Internet | null>
  /** Opens this party. Null ends it for the friends who came that way, not for the network at home. */
  setInternet(party: Publisher | null): Promise<Internet | null>
  /** More time for a party that is open. Without one it does nothing. */
  renewInternet(): Promise<void>
  /** Puts a new link for one friend on the clipboard. The page never sees it. */
  copyInternetLink(): Promise<'copied' | 'busy' | 'unreachable'>
  onInternet(listener: (state: Internet) => void): () => void
  /** Success also lets the page open WebSockets to that host until leaveHost or a reload. */
  resolveInvite(text: string): Promise<Resolved>
  leaveHost(): Promise<void>
  copy(text: string): Promise<void>
  setTheme(theme: Theme): void
  setPlaying(playing: boolean, fullscreen: boolean): void
}

declare global { interface Window { gamelobby?: DesktopBridge } }
