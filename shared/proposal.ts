import type { Catalog } from '../sdk/catalog'
import { validListing, type ServerListing } from './directory'
import { partyLimit, record } from './protocol'

export type ProposalAnswer =
  | { choice: 'pass'; access?: never }
  | { choice: 'play' | 'watch'; access: 'needed' | 'approved' | 'refused' }

export interface Proposal {
  id: string
  server: ServerListing
  expiresAt: number
  answers: Record<string, ProposalAnswer>
}

// Party and proposal IDs both come from randomUUID().
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

export function validRoster(ids: readonly string[]) {
  if (!Array.isArray(ids) || !ids.length || ids.length > partyLimit) return false
  for (const id of ids) if (typeof id !== 'string' || !uuid.test(id)) return false
  return new Set(ids).size === ids.length
}

function validAnswer(value: unknown): value is ProposalAnswer {
  if (!record(value)) return false
  const { choice, access } = value
  if (choice === 'pass') return Object.keys(value).length === 1
  return (choice === 'play' || choice === 'watch') && Object.keys(value).length === 2 &&
    (access === 'needed' || access === 'approved' || access === 'refused')
}

/** Validate parsed JSON. The operator enforces expiry on its own clocks. */
export function validProposal(catalog: Catalog, value: unknown, members: readonly string[]): value is Proposal {
  if (!record(value) || Object.keys(value).length !== 4 || !validRoster(members)) return false
  const { id, server, expiresAt, answers } = value
  if (typeof id !== 'string' || !uuid.test(id) || !validListing(catalog, server) ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || !record(answers)) return false
  const roster = new Set(members)
  for (const key of Object.keys(answers)) {
    if (!roster.has(key) || !validAnswer(answers[key])) return false
  }
  return true
}
