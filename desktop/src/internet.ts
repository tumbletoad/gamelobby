import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { FromHost, InternetState, ToHost } from '../../relay/messages.ts'
import type { Internet, Publisher } from '../bridge.ts'

/** Marks the page's own connection to the server. Friends on the network arrive from this computer's address too. */
export const newLocalKey = () => randomBytes(32).toString('base64url')

export type Setup = { origin: string; key: string }

const secret = /^[A-Za-z0-9_-]{43}$/
const answerLimit = 10_000
const off: InternetState = { state: 'off', error: null, links: [], until: null, guests: [] }

/** What the relay's operator gave this player. Without a complete file the feature does not exist. */
export function readSetup(file: string): Setup | null {
  try {
    const { origin, key } = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof origin !== 'string' || typeof key !== 'string' || !secret.test(key)) return null
    const url = URL.parse(origin)
    return url?.protocol === 'https:' && url.origin === origin ? { origin, key } : null
  } catch {
    return null
  }
}

export function readPublisher(value: unknown): Publisher | null {
  if (value === null) return null
  const { code, playerId } = value as Partial<Record<keyof Publisher, unknown>> ?? {}
  if (typeof code !== 'string' || !/^[A-HJ-NP-Z2-9]{8}$/.test(code) || typeof playerId !== 'string' ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(playerId)) throw new TypeError('Expected a party.')
  return { code, playerId }
}

/**
 * Asks the lobby server to let friends in through the operator's relay. The server makes the connection.
 * The page learns the state only. The key goes to the server and a link to the clipboard.
 */
export function createInternet({ origin, key }: Setup, on: {
  post(message: ToHost): void
  changed(state: Internet): void
  write(text: string): void
}) {
  const operator = new URL(origin).host
  const localKey = newLocalKey()
  const waiting = new Map<number, (answer: { link: string | null; error?: 'busy' | 'unreachable' }) => void>()
  let state: Internet = { operator, ...off }
  let last = 0
  // The server's answers may be older than what the player asked last. After a stop they cannot open anything again.
  let wanted = false

  function update(next: InternetState): Internet {
    on.changed(state = { operator, ...next })
    return state
  }
  /** A link that is still on its way belongs to sharing that has ended. */
  function drop() {
    for (const answer of waiting.values()) answer({ link: null, error: 'unreachable' })
    waiting.clear()
  }

  return {
    localKey,
    state: () => state,
    /** A new server knows nothing yet. Sharing never opens again by itself. */
    started() {
      wanted = false
      drop()
      if (state.state !== 'off') update({ ...off, error: 'unreachable' })
      on.post({ type: 'internet-setup', origin, key, localKey })
    },
    received(message: FromHost) {
      if (message.type === 'internet-state') {
        if (wanted || message.state.state === 'off') update(message.state)
      } else waiting.get(message.id)?.(message)
    },
    set(publisher: Publisher | null): Internet {
      if (publisher ? state.state !== 'off' : !wanted) return state
      wanted = !!publisher
      drop()
      on.post(publisher ? { type: 'internet-open', ...publisher } : { type: 'internet-close' })
      return update(publisher ? { ...off, state: 'connecting' } : off)
    },
    /** More time only. A party that has stopped in the meantime stays closed. */
    renew() { if (state.state === 'on') on.post({ type: 'internet-renew' }) },
    async copy(): Promise<'copied' | 'busy' | 'unreachable'> {
      if (state.state !== 'on') return 'unreachable'
      const id = ++last
      const { link, error } = await new Promise<{ link: string | null; error?: 'busy' | 'unreachable' }>(resolve => {
        const timer = setTimeout(resolve, answerLimit, { link: null, error: 'unreachable' })
        waiting.set(id, answer => {
          clearTimeout(timer)
          resolve(answer)
        })
        on.post({ type: 'internet-link', id })
      })
      waiting.delete(id)
      // Stopping in the meantime also revoked this link.
      if (!link || state.state !== 'on') return error ?? 'unreachable'
      if (!link.startsWith(origin + '/#guest=') || !secret.test(link.slice(origin.length + 8))) return 'unreachable'
      on.write(link)
      return 'copied'
    }
  }
}
