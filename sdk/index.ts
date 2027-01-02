import type { Match, Settings } from './catalog.ts'

export * from '#catalog'
export type { Authority, AuthorityFactory, AuthorityOutput, ComputerPlayer } from './authority.ts'

export interface GameSession {
  selfId: string
  /** A viewer is outside match.players, receives only public snapshots and cannot send input. */
  readonly spectator?: true
  match: Match
  localSettings: Settings
  /** If preferences changed before registration, the callback runs once immediately with the latest settings. */
  onLocalSettings(callback: (settings: Settings) => void): void
  /** Read an asset relative to this game's core or the selected map. */
  asset(pkg: 'core' | 'map', path: string): Promise<ArrayBuffer>
  /** Optional. Report a fraction of real preparation work from 0 to 1. Only ready() admits the player. */
  progress(fraction: number): void
  ready(): void
  /** Abort loading for a player. A spectator failure or a failure after start is local. */
  failed(): void
  /** Tell the local lobby when the game cannot recover a lost graphics device or context. */
  failed(reason: 'graphics'): void
  onStart(callback: () => void): void
  /** Optional. After each mouse capture, say whether the browser granted movement without the system's acceleration.
   *  Settings shows it beside the sensitivity. */
  input(state: { raw: boolean }): void
  send(payload: Uint8Array): void
  onMessage(callback: (sender: 'server', payload: Uint8Array) => void): void
}

export { connect } from '#connect'
