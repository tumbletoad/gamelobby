import { addAbortListener } from 'node:events'
import { WebSocket } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import type { Arrival, PublicOffer, PublicServer } from '../../server/room/public'
import { validListing, type ServerListing } from '../../shared/directory'
import { partyLimit, validName } from '../../shared/protocol'
import type { Access } from '../admission/service'
import { createVisits, discardVisit, redeemVisits, type Consent } from '../admission/visits'
import { reserve, sameDestination, type Directory, type Guest, type Host } from './publication'

interface Options {
  catalog: Catalog
  directory: Directory
  resolve?: Parameters<typeof createVisits>[0]
}

declare const brand: unique symbol
/** Only the operator sees this handle. It binds the approved role, name and authenticated pipe. */
export interface Permit { readonly [brand]: true }
type Published = NonNullable<Awaited<ReturnType<typeof reserve>>>
interface Pending {
  consent: Consent
  arrival: Arrival
  session: AbortSignal
  destination: ServerListing
}

type Refusal = { ok: false; reason: 'gone' | 'changed' | 'full' | 'refused' | 'reconnecting' }
type Inspection = { ok: true; server: ServerListing } | Refusal
type Joined = { ok: true; visits: Guest[] } | Refusal
const refused = { ok: false, reason: 'refused' } as const

/** One trusted operator for a release. It never dials a host supplied by a visitor. */
export function createHosting({ catalog, directory, resolve }: Options) {
  const sessions = createVisits(resolve ?? (() => undefined))
  const pending = new WeakMap<Permit, Pending>()
  const hosts = new Set<Host>()
  const shutdown = new AbortController()
  const live = new Map<string, { publication: Published; room: PublicServer }>()
  const timer = setInterval(check, 1_000).unref()
  let closed = false

  function check() {
    for (const { publication } of live.values()) publication.check()
  }

  async function publish(owner: AbortSignal, offer: PublicOffer, access: Access): Promise<Host | undefined> {
    if (closed || offer.revision !== catalog.revision || typeof access?.accountsOnly !== 'boolean' ||
        access.accountsOnly && !resolve) return
    const policy = { accountsOnly: access.accountsOnly, password: access.password }
    const attempt = reserve(directory, owner, offer, policy, shutdown.signal)
    const publication = attempt instanceof Promise ? await attempt : attempt
    if (!publication) return
    const { host } = publication
    if (closed || host.signal.aborted || [...hosts].some(other => other.id === host.id)) return void host.close()
    hosts.add(host)
    addAbortListener(host.signal, () => {
      hosts.delete(host)
      live.delete(host.id)
    })
    try {
      const room = await publication.open(policy)
      if (!room || closed || host.signal.aborted) return
      live.set(host.id, { publication, room })
      return host
    } finally {
      if (!live.has(host.id)) host.close()
    }
  }

  function capacity(room: PublicServer, server: ServerListing, people: number, players: number): Refusal | undefined {
    if (!room.ownerConnected()) return { ok: false, reason: 'reconnecting' }
    if (people > server.space || players + server.players > server.places) return { ok: false, reason: 'full' }
  }

  function inspect(selection: ServerListing, solo?: 'play' | 'watch'): Inspection {
    if (!validListing(catalog, selection)) return refused
    const host = live.get(selection.id)
    const server = host?.publication.current()
    if (!host || !server) return { ok: false, reason: 'gone' }
    if (!sameDestination(server, selection)) return { ok: false, reason: 'changed' }
    if (solo) {
      const problem = capacity(host.room, server, 1, solo === 'play' ? 1 : 0)
      if (problem) return problem
    }
    return { ok: true, server }
  }

  function lifetime(id: string) {
    return live.get(id)?.publication.host.signal
  }

  function visitor(source: string, session: AbortSignal, account?: string) {
    const actor = sessions.visitor(source, session, account)
    if (!actor) return
    const approve = async (selection: ServerListing, arrival: Arrival, password?: string, hold?: 'party') => {
      const checked = inspect(selection)
      if (!checked.ok) return
      const { server } = checked
      const { socket, name, spectator } = arrival
      if (!(socket instanceof WebSocket) || socket.readyState !== WebSocket.OPEN ||
          typeof name !== 'string' || !validName(name) || spectator !== undefined && spectator !== true) return
      const { publication } = live.get(server.id)!
      const consent = await actor.approve(publication.gate, password, hold)
      if (!consent) return
      if (!inspect(server).ok || !actor.current() || socket.readyState !== WebSocket.OPEN) {
        discardVisit(consent)
        return
      }
      const permit = Object.freeze({}) as Permit
      pending.set(permit, { session, arrival: { socket, name, spectator }, consent, destination: server })
      return permit
    }

    return { current: actor.current, approve }
  }

  function discard(permit: Permit) {
    const item = pending.get(permit)
    if (!item) return
    pending.delete(permit)
    discardVisit(item.consent)
  }

  function join(selection: ServerListing, permits: readonly Permit[]): Joined {
    const checked = inspect(selection)
    if (!checked.ok) return checked
    const { server } = checked
    const { publication, room } = live.get(server.id)!
    if (!Array.isArray(permits) || !permits.length || permits.length > partyLimit) return refused
    const group: Pending[] = []
    for (const permit of permits) {
      const item = pending.get(permit)
      if (!item || item.destination.id !== server.id || item.session.aborted ||
          !sameDestination(item.destination, server)) return refused
      group.push(item)
    }
    const arrivals = group.map(item => item.arrival)
    const players = arrivals.filter(a => !a.spectator).length
    const problem = capacity(room, server, arrivals.length, players)
    if (problem) return problem
    if (!room.accepts(arrivals)) return refused
    const occupants = redeemVisits(publication.gate, group.map(item => item.consent), aliases =>
      !aliases.some(alias => publication.occupied.has(alias)) && inspect(server).ok && room.accepts(arrivals))
    if (!occupants) return refused
    // No yield or application callback after the last roster and capacity check.
    const visits = room.admit(arrivals)
    if (!visits) return refused
    for (const permit of permits) pending.delete(permit)
    return { ok: true, visits: visits.map((visit, i) => publication.track(visit, occupants[i], group[i].session)) }
  }

  function close() {
    if (closed) return
    closed = true
    clearInterval(timer)
    shutdown.abort()
    for (const host of hosts) host.close()
    sessions.close()
  }

  return { publish, inspect, lifetime, visitor, join, discard, check, close }
}
