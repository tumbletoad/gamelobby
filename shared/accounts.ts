import { record } from './protocol'

export const accountPath = '/accounts'
export const accountBytes = 1024
export const sessionMs = 8 * 60 * 60 * 1000
const clockSkewMs = 2 * 60 * 1000

export type AccountRequest =
  | { type: 'request'; email: string }
  | { type: 'verify'; challenge: string; code: string }
  | { type: 'status' }
  | { type: 'revoke' }

export type AccountReply =
  | { type: 'pending'; challenge: string }
  | { type: 'session'; token: string; expiresAt: number }
  | { type: 'active' | 'revoked' | 'invalid' | 'busy' }

export function opaque(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value)
}

// A deliberately narrow ASCII subset. Only the domain is case-insensitive.
function mailbox(value: unknown) {
  if (typeof value !== 'string' || value.length > 254) return
  const [local, domain, extra] = value.split('@')
  if (!domain || extra !== undefined || !local || local.length > 64 ||
      !/^[a-zA-Z0-9_+.-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return
  const labels = domain.split('.')
  if (labels.length < 2 || labels.some(label => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return
  return local + '@' + domain.toLowerCase()
}

export function accountRequest(value: unknown): AccountRequest | undefined {
  if (!record(value)) return
  const { type, challenge, code } = value
  const size = Object.keys(value).length
  if (size === 2 && type === 'request') {
    const email = mailbox(value.email)
    if (email) return { type, email }
  }
  if (size === 3 && type === 'verify' && opaque(challenge) && typeof code === 'string' && /^[0-9]{8}$/.test(code)) {
    return { type, challenge, code }
  }
  if (size === 1 && (type === 'status' || type === 'revoke')) return { type }
}

export function accountReply(value: unknown, status: number, request: AccountRequest['type']): AccountReply | undefined {
  if (!record(value)) return
  const { type, challenge, token, expiresAt } = value
  const size = Object.keys(value).length
  if (size === 1 && type === 'busy' && status === 429) return { type }
  if (size === 1 && type === 'invalid' && status === 400) return { type }
  if (status !== 200) return
  if (request === 'request' && type === 'pending' && size === 2 && opaque(challenge)) return { type, challenge }
  if (request === 'verify' && type === 'session' && size === 3 && opaque(token) &&
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt)) {
    const now = Date.now()
    if (expiresAt > now && expiresAt <= now + sessionMs + clockSkewMs) return { type, token, expiresAt }
  }
  if (size === 1 && ((request === 'status' && type === 'active') || (request === 'revoke' && type === 'revoked'))) {
    return { type }
  }
}
