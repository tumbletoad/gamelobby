import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { inputLimit, inputRate, reconnectWindow, stateLimit } from '../shared/protocol'
import { budget, downloadBudget, type Budget } from './operator-limits'
import { hangup, Pair, randomSecret, type Allowance } from './operator-pair'
import {
  envelopeLimit, handshakeMs, leaseMs, linkMs, parseGuest, parsePublisher, sharingExpired, sharingStopped,
  type AdmissionReply, type GuestMessage, type OperatorMessage, type PublisherMessage
} from './wire'

export const ticketMs = 30_000
/** From an open pipe to the desktop's verdict. The desktop itself gives up after handshakeMs. */
export const settleMs = 2 * handshakeMs
/** The desktop ends a lost seat after its own grace. This covers a desktop that never does. */
export const abandonedMs = reconnectWindow + handshakeMs
const pulseMs = 5000

interface Claim { cookie: string; key: string; ticket?: string; timer: NodeJS.Timeout }

/** One link and the one seat that it can become. */
export interface Slot {
  readonly id: string
  /** Names the cookie, so that two seats in one browser keep one each. */
  readonly index: number
  readonly invite: string
  link: 'open' | 'lapsed' | 'used'
  /** Whoever redeemed the link, until the desktop refuses them. */
  claim?: Claim
  /** Waits for the desktop to say whether it became a seat. */
  candidate?: Pair
  active?: Pair
  /** Ends an unused link, and later a seat without a stream. */
  timer?: NodeJS.Timeout
  // These belong to the seat, so that a new connection does not refill them.
  readonly up: Allowance
  readonly down: Allowance
  readonly attempts: Budget
  readonly assets: Budget
}

interface Lease {
  readonly control: WebSocket
  /** Empty until the desktop has published a party of this release. */
  code: string
  ends: number
  timer: NodeJS.Timeout
  pulse: NodeJS.Timeout
  readonly slots: Map<string, Slot>
  readonly used: string[]
  readonly offers: Budget
  /** Pairs announced to the desktop. It ends its sharing when the control link floods. */
  readonly pairs: Budget
}

export function same(a: string, b: string) {
  const [left, right] = [Buffer.from(a), Buffer.from(b)]
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Keeps one desktop's lease and its guests. The slots are the only record of what a secret opens,
 * so removing a slot revokes everything that belongs to it. `revoked` runs after each such change.
 */
export function createOperator({ revision, capacity, releaseBytes, routeCount, revoked }: {
  revision: string; capacity: number; releaseBytes: number; routeCount: number; revoked(): void
}) {
  const limits = { noServer: true, perMessageDeflate: false, maxFragments: 128, maxBufferedChunks: 512, closeTimeout: 2000 }
  const controls = new WebSocketServer({ ...limits, maxPayload: envelopeLimit })
  const guests = new WebSocketServer({ ...limits, maxPayload: inputLimit + 16 })
  const pipes = new WebSocketServer({ ...limits, maxPayload: stateLimit, autoPong: false })
  let lease: Lease | undefined

  /** A desktop that began to close can no longer take a guest. */
  const live = () => lease?.code && lease.control.readyState === WebSocket.OPEN ? lease : undefined

  function find(matches: (slot: Slot) => boolean) {
    for (const slot of live()?.slots.values() ?? []) if (matches(slot)) return slot
  }

  function tell(message: OperatorMessage) {
    const control = lease?.control
    if (control?.readyState !== WebSocket.OPEN) return
    if (control.bufferedAmount > 64 * 1024) return control.terminate()
    control.send(JSON.stringify(message))
  }

  function forget(slot: Slot) {
    clearTimeout(slot.timer)
    clearTimeout(slot.claim?.timer)
    clearTimeout(slot.candidate?.timer)
    slot.claim = slot.candidate = slot.active = undefined
  }

  /** Ends the sharing. Nothing reopens it, and none of its secrets work for the next one. */
  function end(code: number, guestCode = 4002) {
    if (!lease) return
    const { control, slots, timer, pulse } = lease
    lease = undefined
    clearTimeout(timer)
    clearInterval(pulse)
    for (const slot of slots.values()) forget(slot)
    for (const guest of guests.clients) hangup(guest, guestCode)
    for (const pipe of pipes.clients) hangup(pipe, code)
    hangup(control, code)
    revoked()
  }

  function drop(slot: Slot, notify: boolean) {
    if (!lease?.slots.delete(slot.id)) return
    if (slot.link === 'used' && lease.used.push(slot.invite) > 256) lease.used.shift()
    const { candidate, active } = slot
    forget(slot)
    candidate?.drain(4002)
    active?.drain(4002)
    revoked()
    if (notify) tell({ type: 'expired', slot: slot.id })
  }

  function unclaim(slot: Slot) {
    slot.claim = undefined
    revoked()
  }

  /** The attempt gave no seat. An unused link can admit again, and a seated guest can try again. */
  function release(slot: Slot, pair: Pair) {
    clearTimeout(pair.timer)
    slot.candidate = undefined
    pair.drain(1012)
    if (slot.link === 'lapsed') drop(slot, true)
    else if (slot.link === 'open') unclaim(slot)
  }

  function seat(slot: Slot, pair: Pair) {
    clearTimeout(pair.timer)
    clearTimeout(slot.timer)
    slot.link = 'used'
    slot.candidate = undefined
    const { active } = slot
    slot.active = pair
    active?.end(1012)
    if (pair.over) vacate(slot)
  }

  function vacate(slot: Slot) {
    slot.active = undefined
    clearTimeout(slot.timer)
    slot.timer = setTimeout(() => drop(slot, true), abandonedMs)
  }

  function offer(mine: Lease, id: string) {
    const ms = Math.floor(Math.min(linkMs, mine.ends - performance.now()))
    if (mine.slots.size >= capacity || ms < 1 || !mine.offers()) return tell({ type: 'busy', slot: id })
    const taken = new Set(Array.from(mine.slots.values(), slot => slot.index))
    let index = 0
    while (taken.has(index)) index++
    const slot: Slot = {
      id, index, invite: randomSecret(), link: 'open',
      // The room server polices requests first. These stop a stream that ignores it.
      up: { messages: budget(2 * inputRate, 2048), bytes: budget(2 ** 18, 2 ** 22) },
      down: { messages: budget(4 * inputRate, 2048), bytes: budget(2 ** 20, 2 ** 23) },
      attempts: budget(1, 8),
      assets: downloadBudget(releaseBytes, routeCount)
    }
    slot.timer = setTimeout(() => {
      // A guest who came in time may still get the seat.
      if (slot.candidate) slot.link = 'lapsed'
      else drop(slot, true)
    }, ms)
    mine.slots.set(id, slot)
    tell({ type: 'offered', slot: id, invite: slot.invite, ms })
  }

  /** Returns false for a message that no correct desktop sends. */
  function receive(mine: Lease, message: PublisherMessage): boolean {
    if (message.type === 'publish') {
      if (mine.code) return false
      if (message.revision !== revision) {
        end(4001)
        return true
      }
      mine.code = message.code
    } else if (!mine.code) return false
    if (message.type === 'publish' || message.type === 'renew') {
      clearTimeout(mine.timer)
      mine.timer = setTimeout(() => end(sharingExpired, sharingExpired), leaseMs)
      mine.ends = performance.now() + leaseMs
      tell({ type: message.type === 'publish' ? 'live' : 'renewed', ms: leaseMs })
      return true
    }
    const slot = mine.slots.get(message.slot)
    if (message.type === 'offer') {
      if (!slot) offer(mine, message.slot)
      return !slot
    }
    // An expiry can cross any of these. Then they are about a slot or a pair that is gone.
    if (!slot) return true
    if (message.type === 'revoke') drop(slot, false)
    else if (slot.candidate && same(slot.candidate.id, message.pair)) {
      if (message.type === 'release') release(slot, slot.candidate)
      else if (slot.candidate.attached) seat(slot, slot.candidate)
    }
    return true
  }

  function greet(guest: WebSocket) {
    let pair: Pair | undefined
    const timer = setTimeout(() => guest.terminate(), handshakeMs)
    guest.once('close', () => clearTimeout(timer))
    guest.on('message', (data, binary) => {
      if (guest.readyState !== WebSocket.OPEN) return
      if (pair) return pair.receive(data, binary)
      clearTimeout(timer)
      const hello = binary ? undefined : parseGuest(data.toString())
      if (hello) pair = begin(guest, hello)
      else guest.close(1008)
    })
  }

  function begin(guest: WebSocket, hello: GuestMessage): Pair | undefined {
    const first = hello.type === 'ticket'
    const slot = find(({ claim }) => !!claim &&
      (first ? !!claim.ticket && same(claim.ticket, hello.ticket) : same(claim.key, hello.key)))
    if (!lease || !slot?.claim || !first && slot.link !== 'used' && !slot.candidate) return void guest.close(4002)
    if (first) {
      clearTimeout(slot.claim.timer)
      slot.claim.ticket = undefined
    } else if (slot.candidate || !slot.attempts()) {
      // The browser gave up on its last attempt. Ending that one lets the desktop settle it soon.
      slot.candidate?.end(1012)
      return void guest.close(1013)
    }
    if (!lease.pairs()) {
      if (first) unclaim(slot)
      return void guest.close(1013)
    }
    const pair: Pair = new Pair(guest, slot.up, slot.down, () => { if (slot.active === pair) vacate(slot) })
    slot.candidate = pair
    // No seat can exist before the desktop has dialed.
    pair.timer = setTimeout(() => release(slot, pair), handshakeMs)
    tell({ type: 'pair', slot: slot.id, pair: pair.id, resume: !first })
    return pair
  }

  return {
    occupied: () => !!lease,

    enroll(req: IncomingMessage, socket: Duplex, head: Buffer) {
      controls.handleUpgrade(req, socket, head, control => {
        let answered = true
        const mine: Lease = lease = {
          control, code: '', ends: 0, slots: new Map(), used: [], offers: budget(1, 2 * capacity), pairs: budget(12, 64),
          timer: setTimeout(() => control.terminate(), handshakeMs),
          pulse: setInterval(() => {
            if (!answered) return control.terminate()
            answered = false
            control.ping()
            const now = performance.now()
            for (const slot of mine.slots.values()) slot.active?.check(now)
          }, pulseMs)
        }
        const allowed = budget(20, 128)
        control.on('error', () => {})
        control.on('pong', () => { answered = true })
        control.once('close', code => {
          if (lease !== mine) return
          if (code === sharingExpired || code === sharingStopped) end(code, code)
          else end(1012)
        })
        control.on('message', (data, binary) => {
          if (lease !== mine || control.readyState !== WebSocket.OPEN) return
          const message = !binary && allowed() ? parsePublisher(data.toString()) : undefined
          if (!message || !receive(mine, message)) end(1008)
        })
      })
    },

    admit(invite: string): { reply: AdmissionReply; pass?: { index: number; cookie: string } } {
      const refuse = (reason: 'used' | 'expired' | 'busy') => ({ reply: { ok: false as const, reason } })
      const mine = live()
      if (!mine) return refuse('expired')
      const slot = find(slot => same(slot.invite, invite))
      if (!slot) return refuse(mine.used.some(old => same(old, invite)) ? 'used' : 'expired')
      if (slot.link !== 'open') return refuse(slot.link === 'used' ? 'used' : 'expired')
      if (slot.claim || !slot.attempts()) return refuse('busy')
      const [cookie, ticket, key] = [randomSecret(), randomSecret(), randomSecret()]
      slot.claim = { cookie, ticket, key, timer: setTimeout(() => unclaim(slot), ticketMs) }
      return { reply: { ok: true, code: mine.code, revision, ticket, key }, pass: { index: slot.index, cookie } }
    },

    /** The guest a release cookie belongs to. It opens files only, never a socket. */
    visitor: (index: number, cookie: string) =>
      find(slot => slot.index === index && !!slot.claim && same(slot.claim.cookie, cookie)),

    connect(req: IncomingMessage, socket: Duplex, head: Buffer, current: boolean) {
      guests.handleUpgrade(req, socket, head, guest => {
        guest.on('error', () => {})
        // A browser answers a Ping every two seconds and never sends its own.
        const allowed = budget(8, 64)
        const count = () => { if (!allowed()) guest.terminate() }
        guest.on('ping', count)
        guest.on('pong', count)
        if (current) greet(guest)
        else guest.close(4001)
      })
    },

    /** A pair secret opens one pipe, to the guest it was made for. */
    dial(req: IncomingMessage, socket: Duplex, head: Buffer, id: string): boolean {
      const slot = find(({ candidate }) => !!candidate?.waiting && same(candidate.id, id))
      const pair = slot?.candidate
      if (!slot || !pair) return false
      pipes.handleUpgrade(req, socket, head, pipe => {
        clearTimeout(pair.timer)
        // Without a verdict nobody knows whether the desktop gave the seat away.
        pair.timer = setTimeout(() => drop(slot, true), settleMs)
        pair.attach(pipe)
      })
      return true
    },

    stop() {
      end(1012, 1012)
      for (const guest of guests.clients) hangup(guest, 1012)
      for (const sockets of [controls, guests, pipes]) sockets.close()
    }
  }
}
