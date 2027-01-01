import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { accountRequest, opaque, sessionMs, type AccountReply } from '../../shared/accounts'
import { identities, type IdentityFile } from './identities'

const minute = 60_000
const secret = () => randomBytes(32).toString('hex')
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

export interface AccountOptions {
  deliver(message: { email: string; code: string }, signal: AbortSignal): Promise<void>
  file?: IdentityFile
  /** Monotonic milliseconds. */
  clock?: () => number
}

interface Challenge {
  mailbox: string
  proof: Buffer
  until: number
  attempts: number
  delivered: boolean
}

export function createAccounts({ deliver, file, clock = () => performance.now() }: AccountOptions) {
  const store = identities(file)
  const pepper = randomBytes(32)
  const proof = (handle: string, code: string) => createHmac('sha256', pepper).update(handle).update(code).digest()
  const challenges = new Map<string, Challenge>()
  const sessions = new Map<string, { accountId: string; until: number }>()
  const sending = new Set<AbortController>()
  const sends: { recipient: string; at: number }[] = []
  let closed = false

  function request(email: string, now: number): AccountReply {
    // The response never depends on registration, suppression or delivery. Even a
    // suppressed request gets a fresh handle, unrelated to any outstanding one.
    const challenge = secret()
    const pending = { type: 'pending', challenge } as const
    while (sends.length && sends[0].at <= now - 15 * minute) sends.shift()
    const recipient = store.lookup(email.toLowerCase())
    const recent = sends.filter(send => send.recipient === recipient)
    if (sending.size >= 8 || sends.length >= 60 || recent.length >= 3 || recent.some(send => send.at > now - minute)) {
      return pending
    }
    sends.push({ recipient, at: now })
    for (const [handle, entry] of challenges) if (now >= entry.until) challenges.delete(handle)
    const code = randomInt(100_000_000).toString().padStart(8, '0')
    const entry: Challenge = {
      mailbox: store.lookup(email), proof: proof(challenge, code), until: now + 5 * minute, attempts: 5, delivered: false
    }
    challenges.set(challenge, entry)
    const controller = new AbortController()
    sending.add(controller)
    const timer = setTimeout(() => controller.abort(), 15_000).unref()
    // Reserve capacity before yielding. An adapter that ignores cancellation
    // occupies its slot until it settles and cannot activate a late code.
    void Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) return
        await deliver({ email, code }, controller.signal)
        if (!controller.signal.aborted) entry.delivered = true
      } catch {
        // Adapter errors can contain private mail data.
      } finally {
        if (!entry.delivered) challenges.delete(challenge)
        clearTimeout(timer)
        sending.delete(controller)
      }
    })
    return pending
  }

  function verify(challenge: string, code: string, now: number): AccountReply {
    const entry = challenges.get(challenge)
    if (!entry?.delivered || now >= entry.until) return { type: 'invalid' }
    if (!timingSafeEqual(entry.proof, proof(challenge, code))) {
      if (--entry.attempts === 0) challenges.delete(challenge)
      return { type: 'invalid' }
    }
    // No yield between checking, consuming all sibling challenges and issuing.
    for (const [handle, other] of challenges) if (other.mailbox === entry.mailbox) challenges.delete(handle)
    for (const [key, session] of sessions) if (now >= session.until) sessions.delete(key)
    if (sessions.size >= 2048) return { type: 'busy' }
    const accountId = store.verified(entry.mailbox)
    if (!accountId) return { type: 'busy' }
    const token = secret()
    sessions.set(digest(token), { accountId, until: now + sessionMs })
    return { type: 'session', token, expiresAt: Date.now() + sessionMs }
  }

  function resolve(token: unknown) {
    if (closed || !opaque(token)) return
    const key = digest(token)
    const session = sessions.get(key)
    if (session && clock() < session.until) return { accountId: session.accountId }
    sessions.delete(key)
  }

  return {
    resolve,
    handle(value: unknown, token?: unknown): AccountReply {
      if (closed) return { type: 'busy' }
      const input = accountRequest(value)
      if (!input) return { type: 'invalid' }
      if (input.type === 'status' || input.type === 'revoke') {
        if (!opaque(token)) return { type: 'invalid' }
        if (input.type === 'status') return { type: resolve(token) ? 'active' : 'invalid' }
        sessions.delete(digest(token))
        return { type: 'revoked' }
      }
      if (token !== undefined) return { type: 'invalid' }
      if (input.type === 'request') return request(input.email, clock())
      return verify(input.challenge, input.code, clock())
    },
    close() {
      if (closed) return
      closed = true
      for (const controller of sending) controller.abort()
      challenges.clear()
      sessions.clear()
      pepper.fill(0)
      store.close()
    }
  }
}
