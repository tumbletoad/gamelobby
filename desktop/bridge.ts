export type Sharing = { on: boolean; addresses: string[]; port: number | null; error: string | null }
export type Theme = 'system' | 'light' | 'dark'
export type Resolved =
  | { ok: true; socketUrl: string; code: string }
  | { ok: false; reason: 'invalid' | 'unreachable' | 'version' }

export interface DesktopBridge {
  platform: 'win32' | 'darwin' | 'linux'
  version: string
  /** Reach of the lobby on this computer. Addresses come best first. */
  sharing(): Promise<Sharing>
  setSharing(on: boolean): Promise<Sharing>
  onSharing(listener: (s: Sharing) => void): () => void
  /** Success also lets the page open WebSockets to that host until leaveHost or a reload. */
  resolveInvite(text: string): Promise<Resolved>
  leaveHost(): Promise<void>
  copy(text: string): Promise<void>
  setTheme(theme: Theme): void
  setPlaying(playing: boolean, fullscreen: boolean): void
}

declare global { interface Window { gamelobby?: DesktopBridge } }
