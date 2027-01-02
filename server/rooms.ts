import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { Catalog } from '../sdk/catalog'
import { isVisitCommand } from '../shared/proposal'
import { visitEnded } from '../shared/visit'
import {
  allowance, inputLimit, inputRate, partyLimit, reconnectWindow, record, revisionChanged, validName, type Control, type ErrorEvent
} from '../shared/protocol'
import { parseCommand } from './room/commands'
import { Host, type AuthoritySource } from './room/host'
import { badName, choice, error, Party, type Member } from './room/party'
import { desktopMarker, publish, sameMarker, type RoomHost, type Scope } from './room/publication'
import { offerServer, type PublicOffer } from './room/public'
import type { StartGroup } from './room/visits'
import { timerSetup } from './room/timer'
import { allowedOrigin, link } from './room/transport'
import { localVisitor, visitorListener, type CommunityVisits } from './visitor'
export type { GuestSlot, Publication, RoomHost } from './room/publication'

/** People on this computer, over all rooms. */
const sessionLimit = 256
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function invitation(rooms: Map<string, Party>): string {
  let code: string
  do {
    code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
  } while (rooms.has(code))
  return code
}

interface Seat {
  party: Party
  member: Member
  token: string
  route: number
  previous?: string
  marker?: string
  slot?: Scope['slot']
}

/** A development launcher can pair its terminal with the first local creator. */
interface LocalPreview {
  worker: URL
  created(code: string, offer: () => PublicOffer | undefined): void
}

export function attachRooms(server: Server, catalog: Catalog, source: AuthoritySource,
    extraNames: readonly string[] = [], visits?: StartGroup | CommunityVisits, preview?: LocalPreview): RoomHost & {
      setupTimer(data: unknown): boolean
      setupSharing(data: unknown): boolean
      publicOffer(code: string, playerId: string, localKey: string): PublicOffer | undefined
    } {
  const community = typeof visits === 'object' ? visits : undefined
  if (preview && !community) throw new Error('A local preview needs its own operator')
  let first = preview?.created
  if (community && community.catalog.revision !== catalog.revision) throw new Error('Different operator release')
  const localMembers = new Set<string>()
  const startGroup: StartGroup | undefined = visits && (request => {
    if (!request.members.every(member => localMembers.has(member.id))) {
      return 'Everyone must open the local lobby before visiting a server together.'
    }
    return typeof visits === 'function' ? visits(request) : visits.startGroup(request)
  })
  const visitors = community && visitorListener(community)
  const rooms = new Map<string, Party>()
  // Only the desktop has a switchable listener in front of this server.
  let sharedPort: number | null | undefined
  const sessions = new Map<string, Seat>()
  const routed = new WeakSet<WebSocket>()
  let timer: ReturnType<typeof timerSetup>
  const host = new Host(source, catalog.games, captain => {
    if (!timer) return
    for (const { member, marker } of sessions.values()) {
      if (member.id === captain && member.peer && sameMarker(marker, timer.localKey)) return timer.receipt
    }
  }, preview?.worker)
  // A second interruption can swallow the reply to a resume. Keep at most one
  // fallback per seat, only until the replacement reaches that client.
  const pending = new Map<string, Seat>()
  function acknowledge(seat: Seat) {
    if (seat.previous) pending.delete(seat.previous)
    delete seat.previous
  }
  let nextRoute = 0
  let closed = false
  const sockets = new WebSocketServer({
    noServer: true, path: '/ws', maxPayload: inputLimit + 16,
    maxFragments: 128, maxBufferedChunks: 512, perMessageDeflate: false,
    verifyClient: ({ req }: { req: IncomingMessage }) => sockets.clients.size < 256 && allowedOrigin(req, extraNames) &&
      (!preview || !!community && localVisitor(req, community) && req.headers['x-gamelobby-owner'] === undefined)
  })
  server.on('upgrade', (request, socket, head) => {
    if (visitors && community && request.url?.split('?')[0] === '/visit') {
      return visitors.handleUpgrade(request, socket, head, ws => {
        ws.on('error', () => ws.terminate())
        if (request.url !== '/visit?revision=' + catalog.revision) return ws.close(4001, revisionChanged)
        // Ambient loopback cookies and request headers remain with the lobby.
        community.acceptVisit(ws)
      })
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      ws.on('error', () => ws.terminate())
      const revision = new URLSearchParams(request.url?.split('?')[1]).get('revision')
      if (revision !== catalog.revision) return ws.close(4001, revisionChanged)
      // The forwarder preserves the Host header. A browser needs this origin again on every launch.
      const port = Number(/:(\d+)$/.exec(request.headers.host ?? '')?.[1] ?? 80)
      connect(ws, undefined, desktopMarker(request), port === request.socket.localPort ? undefined : port,
        !!visits && localVisitor(request, community))
    })
  })
  const refresh = setInterval(() => {
    for (const party of rooms.values()) party.refreshPing()
  }, 4000)
  refresh.unref()
  server.once('close', () => {
    closed = true
    clearInterval(refresh)
    for (const seat of sessions.values()) seat.member.beforeLeave?.()
    for (const party of rooms.values()) party.dispose()
    sessions.clear()
    pending.clear()
    rooms.clear()
    sockets.close()
    visitors?.close()
  })

  function connect(socket: WebSocket, scope?: Scope, marker?: string, networkPort?: number, local = false) {
    routed.add(socket)
    const route = ++nextRoute
    const peer = link(socket)
    if (networkPort !== undefined) peer.canLoad = () => sharedPort === undefined || sharedPort === networkPort
    // A recovering stream can deliver many seconds of valid input at once.
    // Limit game work separately from policing sustained connection floods.
    const allowAny = allowance(2 * inputRate, inputRate * reconnectWindow / 1000 + 128)
    const allowControl = allowance(36, 64)
    const allowInput = allowance(inputRate, 60)
    const idle = setTimeout(() => socket.close(1000, 'Idle connection'), 60_000)
    let seat: Seat | undefined
    let blocked = false

    socket.once('close', code => {
      clearTimeout(idle)
      if (closed || !seat || seat.member.peer !== peer) return
      // Only a visitor socket can cancel an admission with a close frame.
      const cancelled = code === visitEnded && !!scope?.party.room.publicServer
      // Firefox can send Going Away before pagehide. A discarded document
      // cannot use its former in-memory credential to reconnect.
      if (blocked || code === 1001 || cancelled) seat.party.remove(seat.member)
      else seat.party.lost(seat.member)
    })

    socket.on('message', (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN || seat && seat.member.peer !== peer) return
      const input = binary && seat && Buffer.isBuffer(raw) && raw.length > 16
      if (!allowAny() || !input && !allowControl()) {
        blocked = true
        return socket.close(1008, 'Too many requests')
      }
      if (binary) {
        if (!seat || !Buffer.isBuffer(raw) || raw.length <= 16) return peer.write(error('Invalid game packet.'))
        if (allowInput()) seat.party.input(seat.member.id, raw, peer.rtt ?? 0)
        return
      }
      const command = parseCommand(raw.toString(), catalog)
      const problem = command ? receive(command) : error('Invalid request.')
      if (problem) {
        peer.write(problem)
        if (scope && !seat) socket.close(1008)
      }
    })

    function bind(next: Seat, used?: string) {
      seat = next
      if (local) localMembers.add(seat.member.id)
      else localMembers.delete(seat.member.id)
      seat.route = route
      clearTimeout(idle)
      acknowledge(seat)
      sessions.delete(seat.token)
      if (used) {
        seat.previous = used
        pending.set(used, seat)
      }
      seat.token = randomBytes(32).toString('base64url')
      sessions.set(seat.token, seat)
      peer.write({ type: 'session', token: seat.token })
    }

    function install(party: Party, id: string, owner?: string) {
      const member: Member = {
        id, peer,
        forget() {
          localMembers.delete(id)
          acknowledge(seat!)
          sessions.delete(seat!.token)
          if (!party.room.players.length) rooms.delete(party.room.code)
          scope?.slot.revoke()
        }
      }
      bind({ party, member, token: '', route, slot: scope?.slot, marker: owner })
      return member
    }

    function receive(command: Control): ErrorEvent | undefined {
      if (command.type === 'leave') {
        if (seat) seat.party.remove(seat.member)
        socket.close(1000)
        return
      }
      if (seat) {
        if (command.type === 'session-ack') {
          acknowledge(seat)
          return
        }
        if (command.type === 'create' || command.type === 'join' || command.type === 'resume') {
          return error('Leave your current room first.')
        }
        if (visits && !local && isVisitCommand(command)) return error('Public server visits are unavailable here.')
        return seat.party.act(seat.member.id, command)
      }
      if (command.type === 'resume') {
        const previous = sessions.get(command.token) ?? pending.get(command.token)
        // A watchdog retry can overtake a delayed resume on the old uplink.
        // Until session-ack both tokens work, but only on a newer connection.
        if (!previous || route <= previous.route || previous.slot !== scope?.slot ||
            scope && !scope.resume || previous.marker && !sameMarker(previous.marker, marker)) {
          return error('Your seat expired. Join the party again.')
        }
        bind(previous, command.token)
        previous.party.resume(previous.member, peer)
        scope?.bound(previous.member)
        return
      }
      if (command.type !== 'create' && command.type !== 'join') return error('Join a room first.')
      if (scope && (scope.resume || command.type !== 'join' || rooms.get(command.code) !== scope.party)) {
        return error('This invitation is for another party.')
      }
      const name = command.name.trim()
      if (!validName(name)) return badName
      if (sessions.size >= sessionLimit) return error('The host is busy. Try again shortly.')
      const id = randomUUID()
      let party: Party
      if (command.type === 'create') {
        const empty = command.gameId === undefined && command.mapId === undefined
        const selected = empty ? undefined : choice(catalog, command.gameId, command.mapId)
        if (!empty && !selected) return error('That game or map is unavailable.')
        party = new Party(invitation(rooms), id, catalog, selected, host, startGroup)
        rooms.set(party.room.code, party)
      } else {
        const target = rooms.get(command.code)
        if (!target || target.room.publicServer) return error('Room not found. Check the invitation code.', 'room-not-found')
        if (command.spectator) {
          if (!target.canSpectate()) {
            // Only a refusal during play lets a waiting friend retry when the round ends.
            // A different game may already be counting down when Watch arrives.
            return error('This game does not offer a spectator view.', target.room.phase === 'lobby' ? 'other' : 'in-progress')
          }
        } else if (target.room.phase !== 'lobby') return error('Wait for the party to return to the lobby.', 'in-progress')
        if (target.room.players.length >= partyLimit) return error('This room is full.', 'room-full')
        party = target
      }
      const member = install(party, id, command.type === 'create' ? marker : undefined)
      party.add(member, name, command.settings, command.type === 'join' && command.spectator)
      if (first && local && command.type === 'create') {
        const created = first
        first = undefined
        created(party.room.code, () => {
          // Keep the original creator and the entire rotation through asynchronous password setup.
          const rotation = JSON.stringify(party.room.queue)
          return offer(party, member, () => !closed && !!member.peer && !member.beforeLeave &&
            party.room.hostId === id && localMembers.has(id) && JSON.stringify(party.room.queue) === rotation)
        })
      }
      scope?.bound(member)
    }
    return install
  }

  function offer(party: Party, member: Member, eligible: () => boolean) {
    return offerServer(catalog, party, member, {
      eligible,
      free: () => closed ? 0 : sessionLimit - sessions.size,
      fresh: socket => !routed.has(socket),
      connect
    })
  }

  function ownerOf(code: string, playerId: string, localKey: string) {
    const party = rooms.get(code)
    if (closed || !party || party.room.hostId !== playerId) return
    for (const seat of sessions.values()) {
      const { member } = seat
      if (seat.party === party && member.id === playerId && member.peer &&
          !member.beforeLeave && sameMarker(seat.marker, localKey)) return seat
    }
  }

  return {
    setupSharing(data) {
      if (!record(data) || data.type !== 'sharing-port') return false
      const port = data.port
      if (port === null || typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) sharedPort = port
      return true
    },
    setupTimer(data) {
      if (!record(data) || data.type !== 'timer-setup') return false
      timer ??= timerSetup(data)
      return true
    },
    publish(code, playerId, localKey, ended) {
      const owner = ownerOf(code, playerId, localKey)
      if (owner) return publish(owner.party, owner.member, partyLimit, ended, connect)
    },
    publicOffer(code, playerId, localKey) {
      const owner = ownerOf(code, playerId, localKey)
      if (!owner) return
      return offer(owner.party, owner.member, () => ownerOf(code, playerId, localKey) === owner)
    }
  }
}
