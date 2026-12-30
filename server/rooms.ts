import { randomInt, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { Command, Event, Room } from '../shared/protocol'
import { parseCommand, payloadLimit } from './room/commands'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function invitation(rooms: Map<string, Party>): string {
  let code: string
  do {
    code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
  } while (rooms.has(code))
  return code
}

// TLS can terminate upstream. Compare the browser's authority to the preserved Host.
function allowedOrigin({ headers: { origin, host } }: IncomingMessage): boolean {
  if (origin === undefined) return true
  const url = URL.parse(origin)
  if (!url || url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) return false
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  return url.host === host?.toLowerCase() ||
    (!url.port && url.host + ':' + defaultPort === host?.toLowerCase())
}

function perSecond(limit: number) {
  const recent: number[] = []
  return () => {
    const now = performance.now()
    while (recent.length && recent[0] <= now - 1000) recent.shift()
    if (recent.length >= limit) return false
    recent.push(now)
    return true
  }
}

function send(socket: WebSocket, text: string) {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > 1024 * 1024) return socket.terminate()
  socket.send(text)
}

type Member = { socket: WebSocket; allowData: () => boolean }
type PartyCommand = Exclude<Command, { type: 'create' | 'join' }>

class Party {
  readonly room: Room
  private readonly members = new Map<string, Member>()
  private loadingTimer?: NodeJS.Timeout
  private allowUpdate = perSecond(2)

  constructor(code: string, hostId: string) {
    this.room = {
      code, hostId, players: [], mode: 'ffa', phase: 'lobby',
      match: null, ready: [], scores: {}, startedAt: null, note: ''
    }
  }

  private broadcast() {
    for (const [selfId, { socket }] of this.members) {
      send(socket, JSON.stringify({ type: 'state', selfId, room: this.room } satisfies Event))
    }
  }

  add(id: string, name: string, socket: WebSocket) {
    const { players, mode } = this.room
    const red = players.filter(player => player.team === 'red').length
    const team = mode === 'ffa' ? null : red * 2 <= players.length ? 'red' : 'blue'
    players.push({ id, name, team })
    this.members.set(id, { socket, allowData: perSecond(60) })
    this.broadcast()
  }

  remove(id: string) {
    const room = this.room
    this.members.delete(id)
    room.players = room.players.filter(player => player.id !== id)
    if (!room.players.length) {
      clearTimeout(this.loadingTimer)
      return
    }
    if (room.hostId === id) room.hostId = room.players[0].id
    if (room.phase === 'loading' || room.phase === 'playing') {
      this.reset('A player disconnected. The round was interrupted.')
    }
    this.broadcast()
  }

  private reset(note: string) {
    clearTimeout(this.loadingTimer)
    const room = this.room
    room.phase = 'lobby'
    room.match = null
    room.ready = []
    room.scores = {}
    room.startedAt = null
    room.note = note
  }

  private launch() {
    const { players, hostId, mode } = this.room
    this.reset('')
    this.room.match = { id: randomUUID(), hostId, mode, players: players.map(p => ({ ...p })) }
    this.room.phase = 'loading'
    this.allowUpdate = perSecond(2)
    this.loadingTimer = setTimeout(() => {
      this.reset('The game took too long to load. Try starting again.')
      this.broadcast()
    }, 30_000)
  }

  act(id: string, command: PartyCommand): string | undefined {
    const room = this.room
    const { players, hostId, phase, mode } = room
    const host = id === hostId
    if ('matchId' in command && command.matchId !== room.match?.id) return
    if (!host && command.type !== 'team' && command.type !== 'ready' && command.type !== 'data') {
      return 'Only the host can do that.'
    }
    switch (command.type) {
      case 'mode':
        if (phase !== 'lobby') return 'Return to the lobby to change modes.'
        if (mode === command.mode) return
        room.mode = command.mode
        players.forEach((player, index) => {
          player.team = room.mode === 'ffa' ? null : index % 2 === 0 ? 'red' : 'blue'
        })
        break
      case 'team': {
        if (phase !== 'lobby' || mode !== 'teams') return 'Choose a team in the team lobby.'
        const player = players.find(player => player.id === id)!
        if (player.team === command.team) return
        player.team = command.team
        break
      }
      case 'launch':
        if (phase !== 'lobby' && phase !== 'results') return 'A round is already in progress.'
        if (players.length < 2) return 'Invite at least one other player.'
        if (mode === 'teams' && new Set(players.map(player => player.team)).size < 2) {
          return 'Each team needs at least one player.'
        }
        this.launch()
        break
      case 'return':
        if (phase === 'lobby') return
        this.reset('')
        break
      case 'ready':
        if (phase !== 'loading' || room.ready.includes(id)) return
        room.ready.push(id)
        if (room.ready.length === players.length) {
          clearTimeout(this.loadingTimer)
          room.phase = 'playing'
          room.startedAt = Date.now()
        }
        break
      case 'data': {
        if (phase !== 'playing' || !this.members.get(id)!.allowData()) return
        const event: Event = { ...command, sender: id }
        const text = JSON.stringify(event)
        for (const [target, { socket }] of this.members) {
          if (host ? target !== id : target === hostId) send(socket, text)
        }
        return
      }
      case 'update':
      case 'finish':
        if (phase !== 'playing') return
        if (Object.keys(command.scores).some(key => !this.members.has(key))) return 'Unknown player in scores.'
        if (command.type === 'update' && !this.allowUpdate()) return
        room.scores = command.scores
        if (command.type === 'finish') room.phase = 'results'
        break
    }
    this.broadcast()
  }
}

export function attachRooms(server: Server): void {
  const rooms = new Map<string, Party>()
  const sockets = new WebSocketServer({
    noServer: true, path: '/ws', maxPayload: payloadLimit + 256,
    verifyClient: ({ req }: { req: IncomingMessage }) => sockets.clients.size < 512 && allowedOrigin(req)
  })
  server.on('upgrade', (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, connect)
  })

  function connect(socket: WebSocket) {
    const id = randomUUID()
    const allowCommand = perSecond(120)
    let party: Party | undefined
    let alive = true
    const idle = setTimeout(() => socket.close(1000, 'Idle connection'), 600_000)
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate()
      alive = false
      socket.ping()
    }, 30_000)
    socket.on('pong', () => { alive = true })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearInterval(heartbeat)
      clearTimeout(idle)
      if (!party) return
      party.remove(id)
      if (!party.room.players.length) rooms.delete(party.room.code)
    })
    socket.on('message', (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return
      if (!allowCommand()) return socket.close(1008, 'Too many requests')
      const command = binary ? null : parseCommand(raw.toString())
      const message = command ? receive(command) : 'Invalid request.'
      if (message) send(socket, JSON.stringify({ type: 'error', message } satisfies Event))
    })

    function receive(command: Command): string | undefined {
      if (command.type !== 'join' && command.type !== 'create') {
        return party ? party.act(id, command) : 'Join a room first.'
      }
      if (party) return 'Leave your current room first.'
      const name = command.name.trim()
      if (!/[^\s\p{Cf}]/u.test(name) || [...name].length > 24 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)) {
        return 'Choose a name with 1 to 24 visible characters.'
      }
      if (command.type === 'create') {
        party = new Party(invitation(rooms), id)
        rooms.set(party.room.code, party)
      } else {
        const target = rooms.get(command.code.trim().toUpperCase())
        if (!target) return 'Room not found. Check the invitation code.'
        if (target.room.phase !== 'lobby') return 'Wait for the party to return to the lobby.'
        if (target.room.players.length >= 8) return 'This room is full.'
        party = target
      }
      clearTimeout(idle)
      party.add(id, name, socket)
    }
  }
}
