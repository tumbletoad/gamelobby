import { validDirectoryOrigin } from '../../relay/directory/list'
import { paired, revisionId, secret } from '../../relay/wire'
import { protocolVersion, type Catalog } from '../../sdk/catalog'
import type { ServerListing } from '../../shared/directory'
import { record, type Room } from '../../shared/protocol'
import {
  validVisitHello, validVisitRoute, visitEnvelope, visitFailure, visitPulse, visitWaiting, type VisitRequest
} from '../../shared/visit'

export interface VisitInvitation { readonly id: string }
export interface Destination {
  server: ServerListing
  choice: 'play' | 'watch'
  name: string
}
export type VisitEntry = { invitation: VisitInvitation } | Destination

const invitations = new WeakMap<VisitInvitation, Destination & { ticket: string }>()

/** Keep the one-use operator ticket out of the app's state, links and logs. */
export function invitation(id: string, destination: Destination, ticket: string): VisitInvitation {
  const invite = Object.freeze({ id })
  invitations.set(invite, { ...destination, ticket })
  return invite
}

export function takeInvitation(invite: VisitInvitation) {
  const entry = invitations.get(invite)
  invitations.delete(invite)
  if (entry) return { ...entry, id: invite.id }
}

export const visitProblems: Partial<Record<number, string>> = {
  [visitFailure.gone]: 'This server is no longer available.',
  [visitFailure.changed]: 'The server changed its game or rules. Check the listing again.',
  [visitFailure.full]: 'The server has too few places available.',
  [visitFailure.refused]: 'The server refused access. Check the entry requirements and try again.',
  [visitFailure.closed]: 'The visit request was cancelled or expired.',
  [visitFailure.busy]: 'The operator is busy. Try again shortly.',
  [visitFailure.reconnecting]: 'The server host is reconnecting. Try again shortly.'
}

function request(catalog: Catalog, operator: string, entry: VisitEntry): VisitRequest | undefined {
  if (!record(entry)) return
  const group = 'invitation' in entry
  if (Object.keys(entry).length !== (group ? 1 : 3)) return
  const invite = group ? takeInvitation(entry.invitation) : undefined
  const destination = group ? invite : entry
  if (!destination || !record(destination.server)) return
  const { server, choice, name } = destination
  const hello: VisitRequest = { type: 'visit', operator, server: { ...server }, choice, name }
  if (invite) hello.party = { id: invite.id, ticket: invite.ticket }
  if (validVisitHello(catalog, operator, hello)) return hello
}

function envelope(data: unknown): unknown {
  if (typeof data !== 'string' || data.length > visitEnvelope) return
  try { return JSON.parse(data) } catch { return }
}

/** The lobby proxies the visit. Only the access link goes to the operator. */
export function visitRoute(operator: string, catalog: Catalog, entry: VisitEntry,
                           onAccess?: (url: string | undefined) => void) {
  if (typeof location === 'undefined' || !validDirectoryOrigin(location.origin) ||
      !validDirectoryOrigin(operator) || operator === location.origin) {
    return { problem: 'Open the local GameLobby with a separate server directory to visit a server.' }
  }
  if (catalog.protocolVersion !== protocolVersion || !revisionId(catalog.revision)) {
    return { problem: 'Reload GameLobby to update the server list.' }
  }
  const first = request(catalog, operator, entry)
  if (!first) return { problem: 'Check your nickname and select the server or answer the party proposal again.' }
  const { server, choice, name } = first
  const group = !!first.party
  let initial = JSON.stringify(first)
  let key = ''
  let access = false
  let expected: 'route' | 'waiting' | 'session' | 'paired' | 'replacement' = 'route'

  function clearAccess() {
    if (!access) return
    access = false
    onAccess?.(undefined)
  }

  return {
    url: location.origin + '/visit',
    visit: {
      accepts(room: Room, selfId: string, initial: boolean) {
        const listing = room.publicServer
        if (listing?.id !== server.id || selfId === room.hostId ||
            room.players.find(player => player.id === selfId)?.name !== name ||
            listing.watchOnly.includes(selfId) !== (choice === 'watch')) return false
        // Seats may change before a lost first state reaches us on resume.
        if (!initial) return true
        return choice === 'watch' ? room.spectators.includes(selfId) :
          room.seats.includes(selfId) || listing.waiting.includes(selfId)
      },
      hello(resume: boolean) {
        if (resume) {
          expected = 'paired'
          return JSON.stringify({ type: 'recover', key })
        }
        const text = initial
        initial = ''
        return text
      },
      receive(data: unknown) {
        if (expected === 'paired') {
          if (data !== paired) return
          expected = 'replacement'
          return 'resume'
        }
        if (expected === 'route') {
          const route = envelope(data)
          if (!validVisitRoute(route, server.password || server.accountsOnly) || route.challenge === route.key) return
          key = route.key
          expected = group ? 'waiting' : 'session'
          if (route.challenge) {
            access = true
            onAccess?.(operator + '/access#' + route.challenge)
          }
          return 'pending'
        }
        if (expected !== 'replacement' && data === visitPulse) return 'pending'
        if (expected === 'waiting') {
          if (data !== visitWaiting) return
          expected = 'session'
          clearAccess()
          return 'pending'
        }
        const session = envelope(data)
        if (!record(session) || session.type !== 'session' || Object.keys(session).length !== 2 ||
            !secret(session.token)) return
        return { token: session.token }
      },
      clearAccess,
      close() {
        initial = key = ''
        clearAccess()
      }
    }
  }
}
