import { record, tokenPattern } from '../shared/protocol'

// Invitations allow a single seat in one release. Only these control messages
// belong to the relay. The paired stream speaks the ordinary room protocol.
export const leaseMs = 2 * 60 * 60 * 1000
export const linkMs = 10 * 60 * 1000
export const handshakeMs = 8_000
export const envelopeLimit = 1024
export const paired = '{"type":"paired"}'
export const sharingExpired = 4003
export const sharingStopped = 4004

export type PublisherMessage =
  | { type: 'publish'; code: string; revision: string }
  | { type: 'renew' }
  | { type: 'offer'; slot: string }
  | { type: 'seated' | 'release'; slot: string; pair: string }
  | { type: 'revoke'; slot: string }

export type OperatorMessage =
  | { type: 'live'; ms: number }
  | { type: 'renewed'; ms: number }
  | { type: 'offered'; slot: string; invite: string; ms: number }
  | { type: 'busy' | 'expired'; slot: string }
  | { type: 'pair'; slot: string; pair: string; resume: boolean }

export type GuestMessage =
  | { type: 'ticket'; ticket: string }
  | { type: 'resume'; key: string }

export type AdmissionReply =
  | { ok: true; code: string; revision: string; ticket: string; key: string }
  | { ok: false; reason: 'used' | 'expired' | 'offline' | 'version' | 'busy' }

export function secret(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value)
}

export function httpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 270) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value
  } catch {
    return false
  }
}

function partyCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-HJ-NP-Z2-9]{8}$/.test(value)
}

export function revisionId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{64}$/.test(value)
}

function lifetime(ms: unknown, limit: number): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= limit
}

function fields(text: string) {
  // All accepted frames use ASCII. Also enforce byte limits at the socket and HTTP layer.
  if (!text || text.length > envelopeLimit) return
  try {
    const value: unknown = JSON.parse(text)
    if (record(value)) return value
  } catch {
    return
  }
}

export function parsePublisher(text: string): PublisherMessage | undefined {
  const value = fields(text)
  if (!value) return
  const { type, code, revision, slot, pair } = value
  const size = Object.keys(value).length
  if (size === 1 && type === 'renew') return { type }
  if (size === 3 && type === 'publish' && partyCode(code) && revisionId(revision)) return { type, code, revision }
  if (!secret(slot)) return
  if (size === 2 && (type === 'offer' || type === 'revoke')) return { type, slot }
  if (size === 3 && (type === 'seated' || type === 'release') && secret(pair)) return { type, slot, pair }
}

export function parseOperator(text: string): OperatorMessage | undefined {
  const value = fields(text)
  if (!value) return
  const { type, slot, ms, invite, pair, resume } = value
  const size = Object.keys(value).length
  if (size === 2 && (type === 'live' || type === 'renewed') && lifetime(ms, leaseMs)) return { type, ms }
  if (!secret(slot)) return
  if (size === 2 && (type === 'busy' || type === 'expired')) return { type, slot }
  if (size === 4 && type === 'offered' && secret(invite) && lifetime(ms, linkMs)) return { type, slot, invite, ms }
  if (size === 4 && type === 'pair' && secret(pair) && typeof resume === 'boolean') return { type, slot, pair, resume }
}

export function parseGuest(text: string): GuestMessage | undefined {
  const value = fields(text)
  if (!value || Object.keys(value).length !== 2) return
  const { type, ticket, key } = value
  if (type === 'ticket' && secret(ticket)) return { type, ticket }
  if (type === 'resume' && secret(key)) return { type, key }
}

export function parseInvite(text: string) {
  const value = fields(text)
  if (!value || !secret(value.invite)) return
  const { invite, revision } = value
  const size = Object.keys(value).length
  // An older page has no stamp. Recognize it only to request a refresh before admission.
  if (size === 1) return { invite, revision: undefined }
  if (size === 2 && revisionId(revision)) return { invite, revision }
}

export function parseAdmission(text: string): AdmissionReply | undefined {
  const value = fields(text)
  if (!value) return
  const { ok, code, revision, ticket, key, reason } = value
  const size = Object.keys(value).length
  if (size === 5 && ok === true && partyCode(code) && revisionId(revision) && secret(ticket) && secret(key)) {
    return { ok, code, revision, ticket, key }
  }
  if (size === 2 && ok === false && (reason === 'used' || reason === 'expired' || reason === 'offline' ||
      reason === 'version' || reason === 'busy')) return { ok, reason }
}
