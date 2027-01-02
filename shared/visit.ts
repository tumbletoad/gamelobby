import type { Catalog } from '../sdk/catalog'
import { validListing, type ServerListing } from './directory'
import { validRoster } from './proposal'
import { record, tokenPattern, validName } from './protocol'

/** First text frame on the lobby's /visit socket. The operator is fixed by the local host. */
export interface VisitRequest {
  type: 'visit'
  operator: string
  server: ServerListing
  choice: 'play' | 'watch'
  name: string
  party?: { id: string; ticket: string }
}

export type VisitHello = VisitRequest | { type: 'recover'; key: string }
export interface VisitRoute { type: 'route'; key: string; challenge?: string }
export const visitEnvelope = 4096
export const visitWaiting = '{"type":"waiting"}'
export const visitPulse = '{"type":"pulse"}'
export const visitEnded = 4002

// The browser never displays free text from a socket close frame.
export const visitFailure = {
  gone: 4010, changed: 4011, full: 4012, refused: 4013, closed: 4014, busy: 4015, reconnecting: 4016
} as const

function secret(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value)
}

export function validVisitHello(catalog: Catalog, origin: string, value: unknown): value is VisitHello {
  if (!record(value)) return false
  const n = Object.keys(value).length
  if (value.type === 'recover') return n === 2 && secret(value.key)
  const { operator, party, server, name, choice } = value
  if (value.type !== 'visit' || operator !== origin || typeof name !== 'string' || !validName(name) ||
      !validListing(catalog, server) || (choice !== 'play' && choice !== 'watch')) return false
  if (choice === 'watch' && !catalog.games.find(game => game.id === server.gameId)?.spectators) return false
  return party === undefined ? n === 5 : n === 6 && record(party) && Object.keys(party).length === 2 &&
    typeof party.id === 'string' && validRoster([party.id]) && secret(party.ticket)
}

export function validVisitRoute(value: unknown, protectedVisit: boolean): value is VisitRoute {
  return record(value) && value.type === 'route' && secret(value.key) &&
    (protectedVisit ? Object.keys(value).length === 3 && secret(value.challenge) : Object.keys(value).length === 2)
}
