/** Only desktop main and its own server utility exchange these messages.
 * Keep capabilities and operator credentials out of page state and logs. */
export interface InternetState {
  state: 'off' | 'connecting' | 'on'
  error: 'unreachable' | 'refused' | 'version' | 'busy' | 'expired' | null
  /** Unused invitations, sorted by expiry in epoch milliseconds. */
  links: number[]
  /** End of this sharing lease, in epoch milliseconds. */
  until: number | null
  guests: string[]
}

export type ToHost =
  | { type: 'internet-setup'; origin: string; key: string; localKey: string }
  | { type: 'internet-open'; code: string; playerId: string }
  | { type: 'internet-renew' }
  | { type: 'internet-link'; id: number }
  | { type: 'internet-close' }

export type FromHost =
  | { type: 'internet-state'; state: InternetState }
  | { type: 'internet-link'; id: number; link: string | null; error?: 'busy' | 'unreachable' }
