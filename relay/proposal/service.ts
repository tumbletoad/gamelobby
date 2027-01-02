import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { Catalog } from '../../sdk/catalog'
import { validListing, type ServerListing } from '../../shared/directory'
import { validRoster, type Proposal, type ProposalAnswer } from '../../shared/proposal'

interface Options<T> {
  catalog: Catalog
  server: ServerListing
  leaderId: string
  members: readonly string[]
  signal: AbortSignal
  changed(): void
  discard?(value: T): void
  clock?: () => number
  holdForParty?: true
}

type Choice = ProposalAnswer['choice']
type Reply<T> = { choice: Choice; refused?: boolean; grant?: { value: T; elapsed: number; wall: number } }
type Commit<T> = (grants: readonly T[], ids: readonly string[]) => boolean

const lifetimeMs = 90_000

/** One proposal for a fixed private party. The operator authenticates every actor. */
export function createProposal<T extends object>({
  catalog, server, leaderId, members, signal, changed, discard, clock = () => performance.now(), holdForParty
}: Options<T>) {
  if ((holdForParty !== undefined && holdForParty !== true) ||
      !validRoster(members) || !members.includes(leaderId) || !validListing(catalog, server)) {
    throw new Error('Invalid proposal')
  }
  const grantMs = holdForParty ? lifetimeMs : 30_000
  const listing = { ...server }
  const roster = new Set(members)
  const id = randomUUID()
  const expiresAt = Date.now() + lifetimeMs
  const until = clock() + lifetimeMs
  const replies = new Map<string, Reply<T>>()
  const pending = new Set<string>()
  let closed = signal.aborted
  let committing = false
  let timer: NodeJS.Timeout | undefined
  const listener = closed ? undefined : addAbortListener(signal, end)

  function release(value: T) {
    try {
      discard?.(value)
    } catch {
      // One failed cleanup must not strand the other members' grants.
    }
  }

  function end() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    listener?.[Symbol.dispose]()
    const previous = [...replies.values()]
    replies.clear()
    if (!committing) {
      for (const reply of previous) if (reply.grant) release(reply.grant.value)
    }
    changed()
  }

  // A timer wakes idle parties. Check both clocks on use even when the timer is late.
  function live(notify = false) {
    if (closed) return false
    const now = clock()
    const wall = Date.now()
    let left = Math.min(until - now, expiresAt - wall)
    if (signal.aborted || left <= 0) {
      end()
      return false
    }
    if (committing) return true
    const expired: T[] = []
    for (const reply of replies.values()) {
      if (!reply.grant) continue
      const remaining = Math.min(reply.grant.elapsed - now, reply.grant.wall - wall)
      if (remaining <= 0) {
        expired.push(reply.grant.value)
        delete reply.grant
        notify = true
      } else left = Math.min(left, remaining)
    }
    if (!timer || notify) {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        live()
      }, Math.ceil(left)).unref()
    }
    for (const value of expired) release(value)
    if (notify && !closed) changed()
    return !closed
  }
  live()

  function snapshot(): Proposal | undefined {
    if (!live()) return
    const answers: Proposal['answers'] = {}
    for (const [member, { choice, grant, refused }] of replies) {
      answers[member] = choice === 'pass' ? { choice } :
        { choice, access: grant ? 'approved' : refused ? 'refused' : 'needed' }
    }
    return { id, server: { ...listing }, expiresAt, answers }
  }

  function cancel(actorId: string) {
    if (!live() || committing || actorId !== leaderId) return false
    end()
    return true
  }

  function replace(actorId: string, choice: Choice) {
    const previous = replies.get(actorId)
    replies.set(actorId, { choice })
    if (previous?.grant) release(previous.grant.value)
    if (!closed && (previous?.choice !== choice || previous.grant || previous.refused)) changed()
  }

  function answer(actorId: string, choice: Choice) {
    if (!live() || committing || !roster.has(actorId) ||
        (choice !== 'play' && choice !== 'watch' && choice !== 'pass')) return false
    if (replies.get(actorId)?.choice !== choice) replace(actorId, choice)
    return true
  }

  function resetAccess(actorId: string) {
    if (committing || !live()) return false
    const reply = replies.get(actorId)
    if (!reply || reply.choice === 'pass') return false
    // Replace even a pending reply. Its request still occupies the slot until it settles.
    replace(actorId, reply.choice)
    return true
  }

  async function approve(actorId: string, choice: 'play' | 'watch', request: () => Promise<T | undefined>,
    deadline = Date.now() + grantMs) {
    if (!live() || committing || pending.has(actorId) || !Number.isSafeInteger(deadline)) return false
    const reply = replies.get(actorId)
    if (!reply || reply.choice === 'pass' || reply.choice !== choice || reply.grant) return false
    const start = Date.now()
    const wall = Math.min(deadline, start + grantMs, expiresAt)
    if (wall <= start) return false
    const elapsed = Math.min(clock() + (wall - start), until)
    pending.add(actorId)
    let value: T | undefined
    try {
      value = await request()
    } catch {
      // Private admission errors never enter the proposal.
    }
    const active = live()
    pending.delete(actorId)
    // Every change replaces the reply, even for play -> pass -> play.
    if (!active || replies.get(actorId) !== reply || clock() >= elapsed || Date.now() >= wall) {
      if (value && typeof value === 'object') release(value)
      return false
    }
    if (!value || typeof value !== 'object') {
      if (!reply.refused) {
        reply.refused = true
        changed()
      }
      return false
    }
    reply.refused = false
    reply.grant = { value, elapsed, wall }
    return live(true) && replies.get(actorId) === reply && !!reply.grant
  }

  function confirm(actorId: string, commit: Commit<T>) {
    if (!live() || committing) return 'closed'
    if (actorId !== leaderId) return 'leader'
    if (replies.size !== roster.size) return 'waiting'
    const ids: string[] = []
    const grants: T[] = []
    for (const member of roster) {
      const reply = replies.get(member)!
      if (reply.choice === 'pass') continue
      if (!reply.grant) return 'access'
      ids.push(member)
      grants.push(reply.grant.value)
    }
    if (!ids.length) return 'empty'
    committing = true
    let accepted = false
    try {
      accepted = commit(grants, ids) === true
      if (!accepted) return 'refused'
      end()
      return 'confirmed'
    } finally {
      committing = false
      // A synchronous abort inside commit can close the proposal before we know who owns the grants.
      if (closed && !accepted) for (const grant of grants) release(grant)
    }
  }

  return { snapshot, answer, approve, resetAccess, confirm, cancel, end }
}
