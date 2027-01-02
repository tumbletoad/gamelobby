import type { Catalog } from '../sdk/catalog'
import { sharingExpired, sharingStopped } from '../relay/wire'
import {
  advancesLoading, allowance, controlLimit, inputLimit, inputRate, loadingReport, matchHeader, packet, readPacket,
  reconnectWindow, revisionChanged, selectionKey, snapshotLimit, spectatorLimit, validDownload, type Command, type Event, type Room
} from '../shared/protocol'
import { noticeReader } from './network/validate'
import { guestRoute, type Admission } from './network/internet'
import { isVisitCommand, visitCommand } from '../shared/proposal'
import { visitEnded, visitFailure } from '../shared/visit'
import { invitation, visitProblems, visitRoute, type Destination, type VisitEntry, type VisitInvitation } from './network/visits'
export type { VisitInvitation, VisitEntry } from './network/visits'

export interface Handlers {
  onOpen(): void
  onReconnecting?(): void
  onEvent(event: Event): void
  onClose(reason: string, cause?: 'internet-expired' | 'internet-stopped'): void
  /** One invitation for the latest answer on the private connection. */
  onVisit?(invitation: VisitInvitation): void
}

export interface VisitHandlers extends Handlers {
  /** The operator's sign-in page while approval is pending. */
  onAccess?(url: string | undefined): void
}

const utf8 = new TextEncoder()
const lostParty = 'Connection lost. Open the invitation to join again.'
const lostServer = 'The connection to the server was lost.'

export function connectVisit(operatorOrigin: string, catalog: Catalog, handlers: VisitHandlers, entry: VisitEntry) {
  return connect(catalog, handlers, visitRoute(operatorOrigin, catalog, entry, url => handlers.onAccess?.(url)))
}

export function connectRoom(catalog: Catalog, handlers: Handlers, route?: string | { url?: string; admission?: Admission }) {
  const { url, admission } = typeof route === 'string' ? { url: route } : route ?? {}
  return connect(catalog, handlers, { url, admission })
}

function connect(catalog: Catalog, handlers: Handlers, route: {
  url?: string; admission?: Admission; problem?: string; visit?: ReturnType<typeof visitRoute>['visit']
}) {
  const { url, admission, visit, problem } = route
  let lost = visit ? lostServer : lostParty
  const guest = admission !== undefined && url === undefined ? guestRoute(admission, catalog.revision) : undefined
  let socket: WebSocket | undefined
  let channel: 'pending' | 'resuming' | 'ready' = 'pending'
  let closed = false
  let token: string | undefined
  let identity: { selfId: string; code: string } | undefined
  let proposal: { id: string; server: Destination['server']; name: string } | undefined
  let request = 0
  let requested: (Destination & { id: string }) | undefined
  let lobby: Pick<Room, 'gameId' | 'mapId' | 'modeId' | 'modePreference' | 'teamPolicy' | 'seats' | 'queue' | 'note'> | undefined
  let active: { id: string; header: Uint8Array; spectator: boolean; watching: boolean } | undefined
  let roundId: string | undefined
  let pending: Extract<Command, { type: 'progress' | 'preparing' | 'ready' | 'failed' }> | undefined
  let phase: Room['phase'] | undefined
  let deadline = 0
  let attempts = 0
  let lastChance: 'waiting' | 'used' | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let downloadTimer: ReturnType<typeof setTimeout> | undefined
  let latestDownload: string | undefined
  let lastMessage = performance.now()
  const visitDeadline = lastMessage + 95_000
  // Absorb a short render hitch without forwarding unbounded high-refresh input.
  const allowInput = allowance(inputRate, 30)

  function forgetDownload() {
    clearTimeout(downloadTimer)
    downloadTimer = undefined
    latestDownload = undefined
  }

  // A fast download can report all 101 percentages in one turn. Keep a
  // single trailing update so it cannot consume the room command budget.
  function sendDownload() {
    downloadTimer = undefined
    if (!latestDownload || channel !== 'ready' || deadline || socket?.readyState !== WebSocket.OPEN) return
    socket.send(latestDownload)
    latestDownload = undefined
    downloadTimer = setTimeout(sendDownload, 250)
  }

  function pageHidden(event: PageTransitionEvent) {
    // A real reload discards the in-memory token. Release the seat while the
    // socket is still usable. A cached page may keep its socket, depending on the browser.
    if (!event.persisted) stop()
  }

  function releaseSeat() {
    // Once resume is on the wire, the host may already have restored the seat.
    if (channel !== 'pending' && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'leave' }))
  }

  function stop(reason?: string, cause?: 'internet-expired' | 'internet-stopped') {
    if (closed) return
    closed = true
    forgetDownload()
    clearTimeout(retry)
    clearInterval(watchdog)
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', pageHidden)
      window.removeEventListener('online', online)
    }
    if (reason === undefined) releaseSeat()
    // Admission may already have taken a place while the first session is in flight.
    // Before that session we cannot send a room command.
    if (reason === undefined && visit && !token && socket?.readyState === WebSocket.OPEN) socket.close(visitEnded)
    else socket?.close()
    socket = undefined
    token = undefined
    visit?.close()
    if (reason) handlers.onClose(reason, cause)
  }

  function send(command: Command) {
    if (closed) return
    if (command.type === 'leave') return stop()
    if (visit && (!identity || command.type === 'join' || command.type === 'create' || isVisitCommand(command))) return
    if (isVisitCommand(command)) {
      const clean = visitCommand(catalog, command)
      if (!clean || channel !== 'ready' || deadline || socket?.readyState !== WebSocket.OPEN) return
      command = clean
      if (command.type === 'cancel-proposal' && requested?.id === command.id) requested = undefined
      if (command.type === 'answer') {
        // A play -> pass -> play change may cross the first ticket on the wire.
        if (command.choice !== 'pass') command.request = ++request
        requested = command.choice !== 'pass' && proposal?.id === command.id ?
          { ...proposal, choice: command.choice } : undefined
      }
    }
    if (command.type === 'watching') {
      if (!active?.spectator || phase !== 'playing' || active.id !== command.matchId || typeof command.active !== 'boolean') return
      active.watching = command.active
      command = { type: 'watching', matchId: active.id, active: active.watching }
    } else if ('matchId' in command && (!active || active.spectator || active.id !== command.matchId)) return
    // Keep at most one update across a broken link. A late progress callback
    // must never replace a ready or failed message.
    if (phase === 'loading' && 'matchId' in command && command.matchId === active?.id) {
      if (command.type === 'ready' || command.type === 'failed') pending = command
      else if ('percent' in command && (!pending ||
        'percent' in pending && advancesLoading(loadingReport(pending), command,
          pending.type === 'progress' ? pending.received : undefined))) pending = command
    }
    if (channel !== 'ready' || deadline || socket?.readyState !== WebSocket.OPEN) return
    if (command.type === 'data') {
      const { payload } = command
      if (phase !== 'playing' || active?.id !== command.matchId ||
          !(payload instanceof Uint8Array) || payload.length < 1 || payload.length > inputLimit ||
          socket.bufferedAmount > 16 * 1024 || !allowInput()) return
      socket.send(packet(active.header, payload))
    } else if (command.type === 'download') {
      // The inventory is private. Send only this map's availability.
      const { gameId, mapId, status } = command
      if (!lobby?.gameId || lobby.gameId !== gameId || lobby.mapId !== mapId || !validDownload(status)) return
      latestDownload = JSON.stringify({ type: 'download', gameId, mapId,
        status: typeof status === 'string' ? status : { percent: status.percent } })
      if (!downloadTimer) sendDownload()
    } else {
      if (command.type === 'return') command = { ...command, roundId: command.roundId ?? roundId }
      if (command.type === 'spectate') {
        const expected = lobby ? lobby.queue[0]?.id : roundId
        if (!expected || typeof command.spectating !== 'boolean' || command.expected !== undefined && command.expected !== expected) return
        command = { type: 'spectate', spectating: command.spectating, expected }
      }
      if (command.type === 'ready-up') {
        if (!lobby?.gameId || typeof command.ready !== 'boolean') return
        command = { type: 'ready-up', ready: command.ready, expected: command.expected ?? selectionKey(lobby, command) }
      }
      if (lobby && (command.type === 'select' || command.type === 'setting' || command.type === 'team' ||
          command.type === 'seat' || command.type === 'launch')) {
        command = { ...command, expected: command.expected ?? selectionKey(lobby, command) }
      }
      const text = JSON.stringify(command)
      if (utf8.encode(text).length <= controlLimit) socket.send(text)
      else handlers.onEvent({ type: 'error', code: 'other', message: 'The request is too large.' })
    }
  }

  function recover(now = performance.now()) {
    if (closed) return
    requested = undefined
    forgetDownload()
    const old = socket
    socket = undefined
    old?.close()
    // The host sends the credential just before the first state. A route
    // can fail between those messages, after the seat has already been made.
    if (!token) return stop(lost)
    if (!deadline) {
      deadline = now + reconnectWindow
      handlers.onReconnecting?.()
    }
    if (now >= deadline) return stop(lost)
    // An unsuccessful extra attempt leaves the original timer in place.
    if (lastChance === 'used') return
    const remaining = deadline - now
    const delay = Math.min(150 * 2 ** attempts++, 2000, remaining)
    if (delay === remaining) lastChance = 'waiting'
    retry = setTimeout(open, delay)
  }

  function session(next: string) {
    token = next
    // The reply itself may be lost during a route change. Retire the old
    // credential only after we have stored its replacement in this page.
    if (deadline && socket?.readyState === WebSocket.OPEN) socket.send('{"type":"session-ack"}')
  }

  function receive(data: unknown, read: ReturnType<typeof noticeReader>) {
    lastMessage = performance.now()
    if (data instanceof ArrayBuffer) {
      if (visit && (!identity || deadline)) return stop(lost)
      if (!active || phase !== 'playing' || deadline || active.spectator && !active.watching) return
      const payload = readPacket(active.header, new Uint8Array(data), active.spectator ? spectatorLimit : snapshotLimit)
      if (payload) handlers.onEvent({ type: 'data', sender: 'server', matchId: active.id, payload })
      return
    }
    const event = typeof data === 'string' && read(data)
    if (!event) return stop('The host sent an invalid message. Reload GameLobby.')
    if (visit && (event.type === 'session' || event.type === 'visit' ||
        (!identity || deadline) && event.type !== 'state')) return stop(lost)
    if (event.type === 'pulse') return
    if (event.type === 'visit') {
      if (requested && requested.id === event.id && request === event.request && !deadline) {
        const invite = invitation(event.id, requested, event.ticket)
        requested = undefined
        handlers.onVisit?.(invite)
      }
      return
    }
    if (event.type === 'session') return session(event.token)
    if (event.type === 'error') {
      if (deadline) return stop(lost)
      if (!identity || event.code === 'removed') stop()
      handlers.onEvent(event)
      return
    }
    const { room, selfId } = event
    const arriving = !identity && !deadline
    if (visit && !visit.accepts(room, selfId, arriving)) {
      return stop('The server, your name or your role changed. Check the listing again.')
    }
    if (!token || identity && (identity.selfId !== selfId || identity.code !== room.code)) {
      return stop(visit ? lost : 'The host changed your seat. Join the party again.')
    }
    identity ??= { selfId, code: room.code }
    lost = room.publicServer ? lostServer : lostParty
    proposal = room.proposal && {
      id: room.proposal.id, server: { ...room.proposal.server }, name: room.players.find(p => p.id === selfId)!.name
    }
    if (requested?.id !== proposal?.id) requested = undefined
    phase = room.phase
    const { gameId, mapId, modeId, modePreference, teamPolicy, seats, queue, note } = room
    if (phase !== 'lobby' || lobby?.gameId !== gameId || lobby?.mapId !== mapId) forgetDownload()
    lobby = phase === 'lobby' ? {
      gameId, mapId, modeId, modePreference, teamPolicy, seats: seats.slice(), queue: queue.length ? [{ ...queue[0] }] : [], note
    } : undefined
    roundId = room.match?.id ?? room.result?.match.id ?? room.publicServer?.interrupted
    const spectator = room.spectators.includes(selfId)
    const match = seats.includes(selfId) || spectator ? room.match : null
    if (active?.id !== match?.id || active && active.spectator !== spectator) {
      active = match ? { id: match.id, header: matchHeader(match.id), spectator, watching: false } : undefined
      pending = undefined
    }
    // A ready player can still fail while waiting for the others to load.
    if (phase !== 'loading' || (room.ready.includes(selfId) && pending?.type !== 'failed')) pending = undefined
    else if (pending && 'percent' in pending && !advancesLoading(room.loading?.[selfId], pending)) {
      pending = undefined
    }
    const resumed = deadline !== 0
    if (resumed) {
      deadline = 0
      attempts = 0
      lastChance = undefined
      clearTimeout(retry)
      if (pending) send(pending)
      if (active?.watching) send({ type: 'watching', matchId: active.id, active: true })
    }
    handlers.onEvent(event)
    // A resumed state may be the first one the app has seen. Install the
    // seat before the open callback decides whether it needs to join.
    if ((resumed || visit && arriving) && !closed) handlers.onOpen()
  }

  // Only try an online hint when backoff reaches the deadline. Keep the
  // original timer and never interrupt a handshake.
  function online() {
    if (closed || socket || lastChance !== 'waiting') return
    lastChance = 'used'
    open()
  }

  function open() {
    if (closed || socket) return
    if (problem) return stop(problem)
    if (admission !== undefined && !guest) return stop('This invitation is no longer valid. Ask for a new link.')
    if (deadline && performance.now() >= deadline) return stop(lost)
    channel = 'pending'
    let ws: WebSocket
    try {
      const target = guest ? new URL(guest.url) : url ? new URL(url) : new URL('/ws', location.href)
      if (target.protocol === 'http:') target.protocol = 'ws:'
      if (target.protocol === 'https:') target.protocol = 'wss:'
      target.searchParams.set('revision', catalog.revision)
      ws = socket = new WebSocket(target)
    } catch {
      return stop(visit ? lost : 'Cannot connect to that host. Check the invitation.')
    }
    lastMessage = performance.now()
    ws.binaryType = 'arraybuffer'
    function ready() {
      // Visits must receive a fresh session before accepting room traffic.
      channel = visit ? 'resuming' : 'ready'
      if (token) ws.send(JSON.stringify({ type: 'resume', token }))
      else handlers.onOpen()
    }
    ws.onopen = () => {
      if (socket !== ws) return
      if (visit) return ws.send(visit.hello(!!token))
      if (!guest) return ready()
      // The relay admission and the host's seat token are independent.
      // Never send a room command until the scoped host pipe is connected.
      ws.send(guest.hello(!!token))
    }
    const read = noticeReader(catalog)
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return
      if (channel === 'ready') return receive(data, read)
      if (visit) {
        lastMessage = performance.now()
        if (!token && lastMessage >= visitDeadline) return stop(lost)
        const reply = visit.receive(data)
        if (!reply) return stop(lost)
        if (reply === 'pending') return
        if (reply === 'resume') return ready()
        if (reply.token === token) return stop(lost)
        channel = 'ready'
        session(reply.token)
        visit.clearAccess()
        return
      }
      if (!guest?.paired(data)) return stop(lost)
      lastMessage = performance.now()
      ready()
    }
    ws.onclose = ({ code }) => {
      if (socket !== ws) return
      if (code === 4001) return stop(revisionChanged)
      if (visit && code === visitEnded) return stop('The visit ended.')
      if (visit && token && (code === visitFailure.busy || code === visitFailure.reconnecting)) return recover()
      if (visit && visitProblems[code]) return stop(visitProblems[code])
      if (guest && code === sharingExpired) return stop('Internet sharing expired. Ask the host for a new link.', 'internet-expired')
      if (guest && code === sharingStopped) return stop('The host stopped Internet sharing.', 'internet-stopped')
      if (code === 4002 || code === 1008 || code === 1009) return stop(lost)
      recover()
    }
  }

  // A black-holed route can leave a WebSocket apparently open for minutes.
  const watchdog = setInterval(() => {
    const now = performance.now()
    if (visit && !token && now >= visitDeadline) return stop(lost)
    if (deadline && now >= deadline) {
      // The host may have resumed the seat but its reply never reached us.
      if (visit || lastChance === 'used') releaseSeat()
      return stop(lost)
    }
    if (socket && now - lastMessage > (deadline ? 3000 : 10_000)) recover(now)
  }, 1000)
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', pageHidden)
    window.addEventListener('online', online)
  }
  queueMicrotask(open)
  return { send, close: () => stop() }
}
