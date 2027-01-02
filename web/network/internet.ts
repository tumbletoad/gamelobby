import {
  envelopeLimit, handshakeMs, httpsOrigin, paired, parseAdmission, revisionId, secret, type AdmissionReply, type GuestMessage
} from '../../relay/wire'
import { shellRevision } from '../release'

declare const admitted: unique symbol
/** A handle for one admitted guest. Its credentials stay in this module. */
export type Admission = { readonly [admitted]: never }
type Refusal = Extract<AdmissionReply, { ok: false }>

const grants = new WeakMap<Admission, { origin: string; revision: string; ticket: string; key: string }>()

/** Leave time to join during a ten-second break. After the first retry,
 * 32 guests sharing eight attempts per second can each use two every eight seconds. */
export function askAgain(tries: number, relay: boolean) {
  if (!relay) return 2000
  return (tries ? 8000 : 4000) + Math.random() * 500
}

async function readReply(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let text = ''
  for (let size = 0; ;) {
    const { done, value } = await reader.read()
    if (done) return parseAdmission(text + decoder.decode())
    size += value.length
    if (size > envelopeLimit) return void reader.cancel().catch(() => {})
    text += decoder.decode(value, { stream: true })
  }
}

/** Exchanges the capability from an invitation. An answer that is not the operator's counts as offline. */
export async function redeem(capability: string): Promise<{ ok: true; code: string; admission: Admission } | Refusal> {
  const { origin } = location
  if (!secret(capability)) return { ok: false, reason: 'expired' }
  if (!httpsOrigin(origin) || !revisionId(shellRevision)) return { ok: false, reason: 'offline' }
  try {
    // Keep the default mode. With 'same-origin' the page's no-referrer policy turns the Origin header into null.
    const response = await fetch(origin + '/admit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: capability, revision: shellRevision }),
      redirect: 'error',
      signal: AbortSignal.timeout(handshakeMs)
    })
    const reply = await readReply(response)
    if (reply?.ok === false) return reply
    if (reply && response.status === 200 && reply.revision === shellRevision) {
      const { code, revision, ticket, key } = reply
      const admission = Object.freeze({}) as Admission
      grants.set(admission, { origin, revision, ticket, key })
      return { ok: true, code, admission }
    }
  } catch {
    // The browser's own error can name the address. The caller needs only the outcome.
  }
  return { ok: false, reason: 'offline' }
}

/** An admission gives one route, for the build it was made for. Keep the route to reconnect. */
export function guestRoute(admission: Admission, revision: string) {
  const grant = grants.get(admission)
  if (!grant || grant.revision !== revision) return
  grants.delete(admission)
  const { origin, key } = grant
  let ticket: string | undefined = grant.ticket
  return {
    url: `${origin.replace('https:', 'wss:')}/guest?revision=${revision}`,
    /** The first message on every socket. Only the first socket can use the ticket. */
    hello(resume: boolean): string {
      let message: GuestMessage = { type: 'resume', key }
      if (!resume) {
        if (!ticket) throw new Error('This admission was already used.')
        message = { type: 'ticket', ticket }
        ticket = undefined
      }
      return JSON.stringify(message)
    },
    paired: (data: unknown) => data === paired
  }
}
