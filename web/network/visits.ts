import type { ServerListing } from '../../shared/directory'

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
