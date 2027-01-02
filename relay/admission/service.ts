import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { listingId as listingPattern } from '../../shared/directory'
import { partyLimit } from '../../shared/protocol'
import { budget, type Budget } from '../operator-limits'

export type Principal = ({ accountId: string } | { visitorId: string }) & {
  /** Recheck this exact session and identity at the operator. */
  current: () => boolean
}

export interface Access {
  accountsOnly: boolean
  password?: string
}

interface Options {
  listingId: string
  signal: AbortSignal
  clock?: () => number
}

interface Approval {
  alias: string
  current: () => boolean
  elapsed: number
  wall: number
}

const partyHoldMs = 90_000
export const soloApprovalMs = 30_000
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

// Bound queued work across listings, including checks whose listing has closed.
let jobs = 0
async function derive(password: unknown, salt: Buffer, charge: Budget) {
  if (jobs >= 16 || typeof password !== 'string' || password.length === 0 || password.length > 128 ||
      /[\ud800-\udfff]/u.test(password)) return
  if (!charge()) return
  jobs++
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 16384, r: 8, p: 5 }, (error, key) => error ? reject(error) : resolve(key))
    })
  } catch {
    return undefined
  } finally {
    jobs--
  }
}

function active(current: () => boolean) {
  try {
    return current() === true
  } catch {
    return false
  }
}

export function createAdmission({ listingId, signal, clock = () => performance.now() }: Options) {
  if (typeof listingId !== 'string' || !listingPattern.test(listingId)) throw new Error('Invalid listing')
  const key = randomBytes(32)
  const scope = randomBytes(12).toString('base64url')
  const pending = new Map<string, Approval>()
  const requests = new WeakMap<Principal, ReturnType<typeof partyDeadline>>()
  const banned = new Set<string>()
  // A full party must be able to finish password checks inside one approval lifetime.
  const attempt = budget(1, partyLimit)
  const attempts = new Map<string, { take: Budget; expires: number }>()
  const changePassword = budget(1, 4)
  let policy: { accountsOnly: boolean; proof?: { salt: Buffer; hash: Buffer } } | undefined
  let revision = 0
  let closed = signal.aborted

  function revoke() {
    revision++
    policy?.proof?.hash.fill(0)
    policy = undefined
    pending.clear()
  }

  function close() {
    closed = true
    signal.removeEventListener('abort', close)
    revoke()
    attempts.clear()
    banned.clear()
    key.fill(0)
  }
  if (!closed) signal.addEventListener('abort', close, { once: true })

  async function setAccess(access: Access) {
    if (closed || signal.aborted) return false
    revoke()
    if (typeof access?.accountsOnly !== 'boolean') return false
    const { accountsOnly, password } = access
    if (password === undefined) {
      policy = { accountsOnly }
      return true
    }
    const version = revision
    const salt = randomBytes(16)
    const hash = await derive(password, salt, changePassword)
    if (!hash || version !== revision || signal.aborted) return false
    policy = { accountsOnly, proof: { salt, hash } }
    return true
  }

  function prune(alias?: string) {
    const elapsed = clock()
    const wall = Date.now()
    let outstanding = 0
    for (const [id, entry] of pending) {
      if (elapsed >= entry.elapsed || wall >= entry.wall) pending.delete(id)
      else if (entry.alias === alias) outstanding++
    }
    return outstanding
  }

  function chargeAttempt(alias: string) {
    const now = performance.now()
    for (const [id, entry] of attempts) if (entry.expires <= now) attempts.delete(id)
    // At most one listing burst plus 60 seconds of refills can be active here.
    const entry = attempts.get(alias)
    if (!entry && attempts.size >= 128) return false
    const take = entry?.take ?? budget(1 / 12, 5, attempt)
    if (!take()) return false
    attempts.set(alias, { take, expires: now + 60_000 })
    return true
  }

  function partyDeadline() {
    return { elapsed: clock() + partyHoldMs, wall: Date.now() + partyHoldMs }
  }

  // Start the gate's own clocks before the visitor joins the password queue.
  function partyPrincipal(principal: Principal): Principal {
    const deadline = partyDeadline()
    const applicant = { ...principal, current: () =>
      principal.current() === true && clock() < deadline.elapsed && Date.now() < deadline.wall }
    requests.set(applicant, deadline)
    return applicant
  }

  async function approve(principal: Principal, password?: unknown, hold?: 'party') {
    if (hold !== undefined && hold !== 'party') return
    const deadline = hold === 'party' ? requests.get(principal) ?? partyDeadline() : undefined
    const access = policy
    if (!access || signal.aborted || !principal || typeof principal !== 'object') return
    let subject: string
    if ('accountId' in principal) {
      if ('visitorId' in principal || typeof principal.accountId !== 'string' || !/^[a-f0-9]{64}$/.test(principal.accountId)) return
      subject = 'account:' + principal.accountId
    } else {
      if (access.accountsOnly || typeof principal.visitorId !== 'string' || !/^[\w-]{16,128}$/.test(principal.visitorId)) return
      subject = 'visitor:' + principal.visitorId
    }
    const alias = scope + createHmac('sha256', key).update(subject).digest().subarray(0, 20).toString('base64url')
    const { current } = principal
    if (banned.has(alias) || !active(current)) return
    if (access.proof) {
      const hash = await derive(password, access.proof.salt, () => chargeAttempt(alias))
      if (!hash || !timingSafeEqual(hash, access.proof.hash) || !active(current)) return
    } else if (password !== undefined) return
    if (access !== policy || signal.aborted || banned.has(alias) || prune(alias) >= 4 || pending.size >= 256) return
    if (deadline && (clock() >= deadline.elapsed || Date.now() >= deadline.wall)) return
    const token = randomBytes(32).toString('base64url')
    const expiry = deadline ?? { elapsed: clock() + soloApprovalMs, wall: Date.now() + soloApprovalMs }
    pending.set(digest(token), { alias, current, ...expiry })
    return token
  }

  function discard(token: string) {
    return typeof token === 'string' && token.length === 43 && /^[\w-]+$/.test(token) && pending.delete(digest(token))
  }

  function redeem(approvals: readonly string[], accept?: (aliases: readonly string[]) => boolean) {
    if (!policy || !Array.isArray(approvals) || !approvals.length || approvals.length > partyLimit) return
    prune()
    const group = new Map<string, Approval>()
    const aliases = new Set<string>()
    for (const token of approvals) {
      if (typeof token !== 'string' || token.length !== 43 || !/^[\w-]+$/.test(token)) return
      const id = digest(token)
      const entry = pending.get(id)
      if (!entry || aliases.has(entry.alias) || banned.has(entry.alias)) return
      group.set(id, entry)
      aliases.add(entry.alias)
    }
    for (const entry of group.values()) if (!active(entry.current)) return
    // Let the operator reject duplicate attendance or a lost place without spending consent.
    if (accept && accept([...aliases]) !== true) return

    // A session check can take time, withdraw the listing, or invalidate another approval.
    // No callbacks or yields between this final pass and committing the whole group.
    prune()
    if (signal.aborted) return
    for (const [id, entry] of group) {
      if (pending.get(id) !== entry || banned.has(entry.alias)) return
    }
    for (const id of group.keys()) pending.delete(id)
    return [...aliases]
  }

  /** The room authenticates the command and verifies current membership. */
  function ban(alias: string) {
    if (closed || signal.aborted || typeof alias !== 'string' || alias.length !== 43 ||
        !alias.startsWith(scope) || !/^[\w-]+$/.test(alias)) return false
    if (banned.has(alias)) return true
    if (banned.size >= 2048) return false
    banned.add(alias)
    return true
  }

  return {
    listingId, setAccess, partyPrincipal, approve, discard, redeem, ban, close,
    // Let queued checks detect replacement even if the next password is identical.
    get accessRevision() { return policy && !signal.aborted ? revision : undefined }
  }
}
