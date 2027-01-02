import { addAbortListener } from 'node:events'
import type { Attendance, PublicOffer, PublicServer, Visit } from '../../server/room/public'
import type { Publication, ServerDetails, ServerListing } from '../../shared/directory'
import { createAdmission, type Access } from '../admission/service'
import type { DirectoryLease, listenDirectory } from '../directory/service'

export type Directory = Pick<Awaited<ReturnType<typeof listenDirectory>>, 'reserve'>
export interface Host {
  readonly id: string
  readonly signal: AbortSignal
  refresh(): ServerListing | undefined
  close(): void
}

export interface Guest extends Visit {
  readonly signal: AbortSignal
}

interface Occupant {
  alias: string
  current(): boolean
}

export function sameDestination(a: ServerDetails, b: ServerDetails) {
  return a.gameId === b.gameId && a.mapId === b.mapId && a.modeId === b.modeId &&
    a.version === b.version && a.places === b.places && a.password === b.password &&
    a.accountsOnly === b.accountsOnly
}

/** One operator lease per dedicated room. An unpublished reservation covers asynchronous setup. */
export function reserve(directory: Directory, owner: AbortSignal, offer: PublicOffer, access: Access) {
  const attendance = offer.current()
  if (!attendance) return
  const { accountsOnly } = access
  const password = access.password !== undefined
  const { revision } = offer
  function report(counts: Attendance): Publication {
    return { public: true, revision, server: { ...counts, accountsOnly, password } }
  }

  const initial = report(attendance)
  const lease = directory.reserve(owner, initial)
  if (lease) return publication(lease, offer, initial, report)
}

function publication(lease: DirectoryLease, offer: PublicOffer, initial: Publication,
  report: (counts: Attendance) => Publication) {
  const { id, signal } = lease
  const gate = createAdmission({ listingId: id, signal })
  const visitors = new Map<string, Occupant & { stop(): void }>()
  const occupied = new Set<string>()
  const listener = addAbortListener(signal, close)
  let server: PublicServer | undefined
  let closed = false
  let next = 0
  let retrying = false

  function close() {
    if (closed) return
    closed = true
    listener[Symbol.dispose]()
    lease.close()
    gate.close()
    server?.close()
    for (const player of [...visitors.keys()]) departed(player)
  }

  function departed(player: string) {
    const visitor = visitors.get(player)
    if (!visitor) return
    visitors.delete(player)
    occupied.delete(visitor.alias)
    visitor.stop()
  }

  async function open(access: Access) {
    if (!await gate.setAccess(access) || closed) return
    const counts = offer.current()
    if (!counts) return
    const update = report(counts)
    if (!sameDestination(initial.server, update.server) || !lease.renew(update)) return
    // Do not yield between first visibility, binding the room and withdrawing on failure.
    server = offer.open(id, {
      ban(player) {
        const visitor = visitors.get(player)
        return !!visitor && gate.ban(visitor.alias)
      },
      departed, rotated: () => refresh(true), ended: close
    })
    if (!server || closed) {
      close()
      return
    }
    next = performance.now() + 10_000
    return server
  }

  function current() {
    const row = lease.current()
    const counts = server?.current()
    if (row && counts && !closed) return { id, name: row.name, ...report(counts).server }
  }

  function refresh(rotation = false) {
    if (closed) return
    if (retrying && performance.now() < next) return lease.current()
    const counts = server?.current()
    if (!counts) return
    const update = report(counts)
    if (rotation) {
      const row = lease.current()
      if (!row || sameDestination(row, update.server)) return row
    }
    // If the shared directory budget is busy, retry until the original lease expires.
    retrying = !lease.renew(update)
    next = performance.now() + (retrying ? 1_000 : 10_000)
    return lease.current()
  }

  function check() {
    if (!lease.current()) return
    for (const visitor of visitors.values()) visitor.current()
    if (performance.now() >= next) refresh()
  }

  function track(visit: Visit, occupant: Occupant, session: AbortSignal): Guest {
    const ended = new AbortController()
    const watch = addAbortListener(session, visit.leave)
    function current() {
      if (closed || ended.signal.aborted) return false
      if (!session.aborted && occupant.current()) return true
      visit.leave()
      return false
    }
    occupied.add(occupant.alias)
    visitors.set(visit.id, {
      alias: occupant.alias, current,
      stop() {
        watch[Symbol.dispose]()
        ended.abort()
      }
    })
    return {
      id: visit.id, signal: ended.signal, leave: visit.leave,
      resume: socket => !!lease.current() && current() && visit.resume(socket)
    }
  }

  const host: Host = { id, signal, refresh, close }
  return { host, open, current, check, gate, occupied, track }
}
