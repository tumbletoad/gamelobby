import { allowance, type Room, type VisitCommand } from '../../shared/protocol'

/** The operator receives public names and opaque member IDs, never the invitation or seat tokens. */
export interface GroupRequest {
  server: Extract<VisitCommand, { type: 'propose' }>['server']
  leaderId: string
  members: { id: string; name: string }[]
  invite(playerId: string, id: string, request: number, ticket: string): void
  changed(): void
}

export type VisitState =
  | { proposal: NonNullable<Room['proposal']> }
  | { visiting: NonNullable<Room['visiting']> }

export interface Group {
  snapshot(): VisitState | undefined
  act(playerId: string, command: Exclude<VisitCommand, { type: 'propose' }>): string | undefined
  departed(playerId: string, leaderId: string): void
  close(): void
}

export type StartGroup = (request: GroupRequest) => Group | string

/** A private party may have one proposal or one visit. A private seat survives the entire trip. */
export function partyVisits(room: Room, start: StartGroup, changed: () => void, invite: GroupRequest['invite']) {
  const canPropose = allowance(1, 8)
  let group: Group | undefined
  let pending = false

  function clear() {
    delete room.proposal
    delete room.visiting
  }

  function end() {
    const old = group
    group = undefined
    pending = false
    clear()
    old?.close()
  }

  function update() {
    pending = false
    const state = group?.snapshot()
    if (!state) return end()
    clear()
    Object.assign(room, state)
  }

  // Group callbacks also run during a host command. Avoid publishing intermediate rosters.
  function notify() {
    if (!group || pending) return
    pending = true
    const current = group
    queueMicrotask(() => {
      if (!pending || current !== group) return
      update()
      changed()
    })
  }

  function act(playerId: string, command: VisitCommand) {
    if (room.publicServer || room.phase !== 'lobby') return 'Visit a server from your private party lobby.'
    const leader = room.hostId === playerId
    if (!leader && command.type !== 'answer' && !(command.type === 'back' && !command.all)) {
      return 'Only the party leader can do that.'
    }
    if (command.type === 'propose') {
      if (group) return 'Finish the current visit or proposal first.'
      if (room.disconnected.length) return 'Wait for everyone to reconnect before proposing a server.'
      if (!canPropose()) return 'Wait a moment before proposing another server.'
      const result = start({
        server: command.server, leaderId: playerId, members: room.players.map(({ id, name }) => ({ id, name })),
        changed: notify, invite
      })
      if (typeof result === 'string') return result
      group = result
      update()
      changed()
      return
    }
    if (!group || command.id !== (command.type === 'back' ? room.visiting?.id : room.proposal?.id)) {
      // The public connection may have closed first. A personal return is
      // already complete in that case and must leave a newer visit alone.
      if (command.type === 'back' && !command.all) return
      return 'This visit or proposal has ended.'
    }
    const problem = group.act(playerId, command)
    if (pending) {
      update()
      changed()
    }
    return problem
  }

  return {
    act, end,
    cancelProposal() {
      if (room.proposal) end()
    },
    departed(playerId: string) {
      if (!group) return
      if (room.proposal) return end()
      group.departed(playerId, room.hostId)
      update()
    }
  }
}
