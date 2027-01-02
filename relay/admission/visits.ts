import { randomBytes } from 'node:crypto'
import { partyLimit } from '../../shared/protocol'
import { budget } from '../operator-limits'
import type { createAdmission, Principal } from './service'

type Gate = ReturnType<typeof createAdmission>
type Resolve = (token: unknown) => { accountId: string } | undefined

declare const brand: unique symbol
export interface Consent { readonly [brand]: true }
export interface Visitor {
  current(): boolean
  approve(gate: Gate, password?: string, hold?: 'party'): Promise<Consent | undefined>
}

interface Grant {
  gate: Gate
  token: string
  current: () => boolean
}

const grants = new WeakMap<Consent, Grant>()
const queueMs = 15_000

export function discardVisit(consent: Consent) {
  const grant = grants.get(consent)
  if (!grant) return false
  grants.delete(consent)
  grant.gate.discard(grant.token)
  return true
}

export function redeemVisits(gate: Gate, consents: readonly Consent[], accept?: (aliases: readonly string[]) => boolean) {
  if (!Array.isArray(consents) || !consents.length || consents.length > partyLimit) return
  const group: Grant[] = []
  for (const consent of consents) {
    const grant = grants.get(consent)
    if (!grant || grant.gate !== gate) return
    group.push(grant)
  }
  const aliases = gate.redeem(group.map(grant => grant.token), accept)
  if (!aliases) return
  for (const consent of consents) grants.delete(consent)
  return aliases.map((alias, i) => ({ alias, current: group[i].current }))
}

/** One operator owns all visitor connections and the password queue across its listings. */
export function createVisits(resolve: Resolve) {
  const connect = budget(32, 1024)
  const request = budget(16, 512)
  const sources = new Map<string, ReturnType<typeof limits>>()
  const sessions = new Set<() => void>()
  const waiting = new Set<() => void>()
  let closed = false
  let outstanding = 0
  let running = 0

  function limits() {
    return {
      sessions: 0, outstanding: 0, last: 0,
      connect: budget(8, 128, connect), request: budget(4, 128, request)
    }
  }

  function identity(token: string) {
    try {
      const id = resolve(token)?.accountId
      if (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) return id
    } catch {
      // Resolver failures may contain private session data.
    }
  }

  function visitor(source: string, signal: AbortSignal, account?: string): Visitor | undefined {
    if (closed || signal.aborted || sessions.size >= 1024 || typeof source !== 'string' ||
        !source.length || source.length > 128) return
    const now = performance.now()
    if (sources.size >= 4096) {
      // After 32 seconds idle both source budgets have fully replenished.
      for (const [id, limit] of sources) {
        if (!limit.sessions && !limit.outstanding && now - limit.last >= 32_000) sources.delete(id)
      }
      if (sources.size >= 4096 && !sources.has(source)) return
    }
    const limit = sources.get(source) ?? limits()
    if (limit.sessions >= 128 || !limit.connect()) return
    limit.last = now
    sources.set(source, limit)

    if (account !== undefined && (typeof account !== 'string' || !account.length || account.length > 256)) return
    const accountId = account === undefined ? undefined : identity(account)
    if (closed || signal.aborted || (account !== undefined && !accountId)) return
    const principal: Principal = accountId ? { accountId, current } :
      { visitorId: randomBytes(32).toString('base64url'), current }
    let busy = false
    let cancel: (() => void) | undefined
    limit.sessions++
    sessions.add(stop)
    signal.addEventListener('abort', stop, { once: true })

    function stop() {
      if (!sessions.delete(stop)) return
      account = undefined
      signal.removeEventListener('abort', stop)
      limit.sessions--
      cancel?.()
    }

    function current() {
      if (!sessions.has(stop)) return false
      if (!signal.aborted && (account === undefined || identity(account) === accountId)) return true
      stop()
      return false
    }

    function waitForSlot() {
      return new Promise<boolean>(resolve => {
        function finish(reserved: boolean) {
          clearTimeout(timer)
          waiting.delete(start)
          cancel = undefined
          resolve(reserved)
        }
        const start = () => finish(true)
        cancel = () => finish(false)
        const timer = setTimeout(cancel, queueMs).unref()
        waiting.add(start)
      })
    }

    async function approve(gate: Gate, password?: string, hold?: 'party') {
      if (hold !== undefined && hold !== 'party') return
      const applicant = hold === 'party' ? gate.partyPrincipal(principal) : principal
      const revision = gate.accessRevision
      if (revision === undefined || busy || outstanding >= 128 || limit.outstanding >= partyLimit ||
          !sessions.has(stop) || !limit.request()) return
      limit.last = performance.now()
      if (!current() || (password !== undefined && (typeof password !== 'string' || password.length > 128))) return
      busy = true
      outstanding++
      limit.outstanding++
      let reserved = false
      try {
        if (password !== undefined) {
          if (running < 8) {
            running++
            reserved = true
          } else {
            const until = performance.now() + queueMs
            const wall = Date.now() + queueMs
            reserved = await waitForSlot()
            if (!reserved || performance.now() >= until || Date.now() >= wall ||
                revision !== gate.accessRevision || !current()) return
          }
        }
        const token = await gate.approve(applicant, password, hold)
        if (!token) return
        if (revision !== gate.accessRevision || !applicant.current()) {
          gate.discard(token)
          return
        }
        const consent = Object.freeze({}) as Consent
        grants.set(consent, { gate, token, current })
        return consent
      } finally {
        busy = false
        outstanding--
        limit.outstanding--
        if (reserved) {
          const next = waiting.values().next().value
          if (next) next() // Transfer this slot before another request can take it.
          else running--
        }
      }
    }

    return { current, approve }
  }

  function close() {
    closed = true
    for (const stop of sessions) stop()
    sources.clear()
  }

  return { visitor, close }
}
