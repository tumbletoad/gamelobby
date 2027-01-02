import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import { partyLimit, rotationPlaces, selectionRules, validName } from '../../shared/protocol'
import type { Member, Party } from './party'
import type { Scope } from './publication'

export interface Attendance {
  gameId: string
  mapId: string
  modeId?: string
  version: string
  players: number
  places: number
  /** How many people can still come in, to play or to watch. None while the owner is away. */
  space: number
  spectators: number
}

/** Private operator interface. No account data, admissions or invitation codes travel to the game. */
export interface Arrival {
  socket: WebSocket
  name: string
  spectator?: true
}

export interface Visit {
  id: string
  resume(socket: WebSocket): boolean
  leave(): void
}

interface Operator {
  ban(id: string): boolean
  departed(id: string): void
  rotated?(): void
  ended(): void
}

export interface PublicServer {
  ownerConnected(): boolean
  current(): Attendance | undefined
  accepts(group: readonly Arrival[]): boolean
  admit(group: readonly Arrival[]): Visit[] | undefined
  close(): void
}

export interface PublicOffer {
  readonly revision: string
  current(): Attendance | undefined
  open(id: string, operator: Operator): PublicServer | undefined
}

interface Routes {
  eligible(): boolean
  /** How many more people this computer can hold. */
  free(): number
  fresh(socket: WebSocket): boolean
  connect(socket: WebSocket, scope: Scope): (party: Party, id: string) => Member
}

/** An offer is tied to one local owner. It does not reserve the room or admit anyone. */
export function offerServer(catalog: Catalog, party: Party, owner: Member, routes: Routes): PublicOffer | undefined {
  const { room } = party
  const space = () => owner.peer ? Math.max(0, Math.min(partyLimit - room.players.length, routes.free())) : 0
  function report(places: number): Attendance {
    const { game, map } = selectionRules(catalog, room)!
    return {
      gameId: game.id, mapId: map.id, version: game.version, ...(room.modeId && { modeId: room.modeId }),
      players: room.seats.length + (room.publicServer?.waiting.length ?? 0), places, space: space(), spectators: room.spectators.length
    }
  }

  function current() {
    // A previous private result, failure notice or queue credit can identify a friend.
    if (!routes.eligible() || room.phase !== 'lobby' || room.players.length !== 1 || room.result || room.note ||
        room.proposal || room.visiting ||
        room.queue.some(item => item.addedById !== owner.id)) return
    const places = rotationPlaces(catalog, room.queue)
    if (places) return report(places)
  }
  if (!current()) return

  function open(id: string, operator: Operator): PublicServer | undefined {
    const approved = current()
    if (!approved || typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return
    const { places } = approved
    let closed = false
    owner.beforeLeave = close
    party.startServer(id, places, operator.rotated)

    function close() {
      if (closed) return
      closed = true
      delete owner.beforeLeave
      party.closeServer()
      operator.ended()
    }

    function usable(socket: WebSocket) {
      return socket instanceof WebSocket && socket.readyState === WebSocket.OPEN && routes.fresh(socket)
    }

    function accepts(group: readonly Arrival[]) {
      if (closed || !Array.isArray(group) || !group.length || group.length > space()) return false
      let players = room.seats.length + room.publicServer!.waiting.length
      const seen = new Set<WebSocket>()
      for (const arrival of group) {
        if (!arrival || typeof arrival.name !== 'string' || !validName(arrival.name) ||
            !usable(arrival.socket) || seen.has(arrival.socket)) return false
        seen.add(arrival.socket)
        if (arrival.spectator === undefined) {
          if (++players > places) return false
        } else if (arrival.spectator !== true || !party.canSpectate()) return false
      }
      return true
    }

    function attach(socket: WebSocket) {
      const id = randomUUID()
      let pending: WebSocket | undefined
      let active = true
      const scope: Scope = {
        party, resume: true,
        slot: {
          revoke() {
            if (!active) return
            active = false
            pending?.terminate()
            operator.departed(id)
          }
        },
        bound() { pending = undefined }
      }
      // The first pipe has already been accepted for this exact visitor by the operator.
      // Later pipes must present the rotating room token as well as arriving on this route.
      const member = routes.connect(socket, scope)(party, id)
      member.ban = () => active && !closed && operator.ban(id)
      const visit: Visit = {
        id,
        resume(next) {
          if (closed || !active || pending || !usable(next)) return false
          pending = next
          next.once('close', () => { if (pending === next) pending = undefined })
          routes.connect(next, scope)
          return true
        },
        leave() {
          if (!active || closed) return
          member.peer?.close(4002)
          party.remove(member)
        }
      }
      return { member, visit }
    }

    return {
      current: () => closed ? undefined : report(places),
      ownerConnected: () => !closed && !!owner.peer,
      accepts,
      admit(group) {
        if (!accepts(group)) return
        const batch = group.map(({ socket, name, spectator }) => ({ ...attach(socket), name, spectator: !!spectator }))
        party.admit(batch)
        return batch.map(item => item.visit)
      },
      close
    }
  }
  return { revision: catalog.revision, current, open }
}
