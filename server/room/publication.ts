import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import { guestLimit, tokenPattern } from '../../shared/protocol'
import type { Member, Party } from './party'

export interface GuestSlot {
  /** Attach one authenticated pipe. Only a successful bind consumes an invitation. */
  attach(socket: WebSocket, resume: boolean, seated: (id: string) => void): boolean
  revoke(): void
}

export interface Publication {
  eligible(): boolean
  offer(revoked: () => void): GuestSlot | undefined
  close(): void
}

export interface RoomHost {
  publish(code: string, playerId: string, localKey: string, ended: () => void): Publication | undefined
}

export interface Scope {
  slot: Pick<GuestSlot, 'revoke'>
  party: Party
  resume: boolean
  bound(member: Member): void
}

// The LAN forwarder also originates on loopback. Only desktop main can mark
// the local WebSocket. Keep its header private even when setup IPC arrives late.
export function desktopMarker({ socket, headers }: IncomingMessage) {
  const host = '127.0.0.1:' + socket.localPort
  const key = headers['x-gamelobby-owner']
  if (socket.remoteAddress === '127.0.0.1' && socket.localAddress === '127.0.0.1' &&
      headers.host === host && headers.origin === 'http://' + host &&
      typeof key === 'string' && tokenPattern.test(key)) return key
}

export function sameMarker(actual: string | undefined, expected: string | undefined) {
  return !!actual && !!expected && tokenPattern.test(actual) && tokenPattern.test(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

/** A publication is tied to the original member, never just a room code or captain's role. */
export function publish(party: Party, owner: Member, capacity: number, ended: () => void,
    connect: (socket: WebSocket, scope: Scope) => void): Publication {
  const slots = new Set<GuestSlot>()
  let unused = 0

  function eligible() {
    return owner.beforeLeave === end && !!owner.peer && party.room.hostId === owner.id
  }

  function close() {
    if (owner.beforeLeave !== end) return
    delete owner.beforeLeave
    for (const slot of slots) slot.revoke()
  }

  function end() {
    // Let the publisher signal the reason before individual slots are revoked.
    try { ended() } finally { close() }
  }

  function offer(revoked: () => void) {
    if (!eligible() || party.room.players.length + unused >= capacity || slots.size >= guestLimit) return
    let guest: Member | undefined
    let pending: WebSocket | undefined
    const slot: GuestSlot = {
      attach(socket, resume, seated) {
        if (!slots.has(slot) || pending || !!guest !== resume || socket.readyState !== WebSocket.OPEN) return false
        pending = socket
        socket.once('close', () => { if (pending === socket) pending = undefined })
        connect(socket, {
          slot, party, resume,
          bound(member) {
            pending = undefined
            if (!guest) unused--
            guest = member
            seated(member.id)
          }
        })
        return true
      },
      revoke() {
        if (!slots.delete(slot)) return
        // The publisher may already be sending the reason sharing ended.
        if (pending?.readyState === WebSocket.OPEN) pending.terminate()
        if (guest) {
          guest.peer?.close(4002)
          party.remove(guest)
        } else unused--
        revoked()
      }
    }
    unused++
    slots.add(slot)
    return slot
  }

  owner.beforeLeave = end
  return { eligible, offer, close }
}
