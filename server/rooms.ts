import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { Catalog } from '../sdk/catalog'
import {
  inputLimit, partyLimit, revisionChanged, validName, type Control, type ErrorEvent
} from '../shared/protocol'
import { parseCommand } from './room/commands'
import { Host, type AuthoritySource } from './room/host'
import { badName, choice, error, Party, type Member } from './room/party'
import { allowance, allowedOrigin, link } from './room/transport'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function invitation(rooms: Map<string, Party>): string {
  let code: string
  do {
    code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
  } while (rooms.has(code))
  return code
}

interface Seat { party: Party; member: Member; token: string }

export function attachRooms(server: Server, catalog: Catalog, source: AuthoritySource, extraNames: readonly string[] = []) {
  const host = new Host(source, catalog.games)
  const rooms = new Map<string, Party>()
  const sessions = new Map<string, Seat>()
  const capacity = partyLimit(catalog)
  let closed = false
  const sockets = new WebSocketServer({
    noServer: true, path: '/ws', maxPayload: inputLimit + 16,
    maxFragments: 128, maxBufferedChunks: 512, perMessageDeflate: false,
    verifyClient: ({ req }: { req: IncomingMessage }) => sockets.clients.size < 256 && allowedOrigin(req, extraNames)
  })
  server.on('upgrade', (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, ws => connect(ws, request))
  })
  const refresh = setInterval(() => {
    for (const party of rooms.values()) party.refreshPing()
  }, 4000)
  refresh.unref()
  server.once('close', () => {
    closed = true
    clearInterval(refresh)
    for (const party of rooms.values()) party.dispose()
    sessions.clear()
    rooms.clear()
    sockets.close()
  })

  function connect(socket: WebSocket, request: IncomingMessage) {
    socket.on('error', () => socket.terminate())
    const revision = new URLSearchParams(request.url?.split('?')[1]).get('revision')
    if (revision !== catalog.revision) return socket.close(4001, revisionChanged)
    const peer = link(socket)
    const allowAny = allowance(180, 180)
    const allowControl = allowance(36, 64)
    const allowInput = allowance(90, 60)
    const idle = setTimeout(() => socket.close(1000, 'Idle connection'), 60_000)
    let seat: Seat | undefined
    let blocked = false

    socket.once('close', () => {
      clearTimeout(idle)
      if (closed || !seat || seat.member.peer !== peer) return
      if (blocked) seat.party.remove(seat.member)
      else seat.party.lost(seat.member)
    })

    socket.on('message', (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN || seat && seat.member.peer !== peer) return
      if (!allowAny() || !binary && !allowControl()) {
        blocked = true
        return socket.close(1008, 'Too many requests')
      }
      if (binary) {
        if (!seat || !Buffer.isBuffer(raw) || raw.length <= 16) return peer.write(error('Invalid game packet.'))
        if (allowInput()) seat.party.input(seat.member.id, raw, peer.rtt ?? 0)
        return
      }
      const command = parseCommand(raw.toString())
      const problem = command ? receive(command) : error('Invalid request.')
      if (problem) peer.write(problem)
    })

    function bind(next: Seat) {
      seat = next
      clearTimeout(idle)
      sessions.delete(seat.token)
      seat.token = randomBytes(32).toString('base64url')
      sessions.set(seat.token, seat)
      peer.write({ type: 'session', token: seat.token })
    }

    function receive(command: Control): ErrorEvent | undefined {
      if (command.type === 'leave') {
        if (seat) seat.party.remove(seat.member)
        socket.close(1000)
        return
      }
      if (seat) {
        if (command.type === 'create' || command.type === 'join' || command.type === 'resume') {
          return error('Leave your current room first.')
        }
        return seat.party.act(seat.member.id, command)
      }
      if (command.type === 'resume') {
        const previous = sessions.get(command.token)
        if (!previous) return error('Your seat expired. Join the party again.')
        bind(previous)
        previous.party.resume(previous.member, peer)
        return
      }
      if (command.type !== 'create' && command.type !== 'join') return error('Join a room first.')
      const name = command.name.trim()
      if (!validName(name)) return badName
      if (sessions.size >= 256) return error('The host is busy. Try again shortly.')
      const id = randomUUID()
      let party: Party
      if (command.type === 'create') {
        const selected = choice(catalog, command.gameId, command.mapId)
        if (!selected) return error('That game or map is unavailable.')
        party = new Party(invitation(rooms), id, catalog, selected, host)
        rooms.set(party.room.code, party)
      } else {
        const target = rooms.get(command.code)
        if (!target) return error('Room not found. Check the invitation code.', 'room-not-found')
        if (target.room.phase !== 'lobby') return error('Wait for the party to return to the lobby.', 'in-progress')
        if (target.room.players.length >= capacity) return error('This room is full.', 'room-full')
        party = target
      }
      const member: Member = {
        id, peer,
        forget() {
          sessions.delete(seat!.token)
          if (!party.room.players.length) rooms.delete(party.room.code)
        }
      }
      bind({ party, member, token: '' })
      party.add(member, name, command.settings)
    }
  }
}
