import type { Match, Settings } from './catalog'

export * from './catalog'
export type { Authority, AuthorityFactory, AuthorityOutput, ComputerPlayer } from './authority'

export interface GameSession {
  selfId: string
  match: Match
  localSettings: Settings
  onLocalSettings(callback: (settings: Settings) => void): void
  /** Read an asset relative to this game's core or the selected map. */
  asset(pkg: 'core' | 'map', path: string): Promise<ArrayBuffer>
  ready(): void
  /** Report failure to initialize so nobody is left waiting in a broken match. */
  failed(): void
  onStart(callback: () => void): void
  send(payload: Uint8Array): void
  onMessage(callback: (sender: 'server', payload: Uint8Array) => void): void
}

export { connect } from './connect'
