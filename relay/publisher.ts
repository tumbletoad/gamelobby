import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import type { GuestSlot, Publication, RoomHost } from '../server/rooms'
import { allowance, inputLimit, record } from '../shared/protocol'
import type { FromHost, InternetState, ToHost } from './messages'
import {
  envelopeLimit, handshakeMs, httpsOrigin, parseOperator, secret, sharingExpired, sharingStopped,
  type OperatorMessage, type PublisherMessage
} from './wire'

type Setup = Extract<ToHost, { type: 'internet-setup' }>
type Problem = InternetState['error']
type Report = (message: FromHost) => void
type Offer = {
  gate: GuestSlot
  request?: number
  until?: number
  player?: string
  candidate?: WebSocket
  timer?: NodeJS.Timeout
}

function off(report: Report, error: Problem) {
  report({ type: 'internet-state', state: { state: 'off', error, until: null, links: [], guests: [] } })
}

function failed(report: Report, id: number, error: 'busy' | 'unreachable') {
  report({ type: 'internet-link', id, error, link: null })
}

/** Only the local desktop can enroll this utility. No DNS or socket until a marked owner opts in. */
export function createPublisher(rooms: RoomHost, revision: string, report: Report, options?: { ca?: Buffer }) {
  let setup: Setup | undefined
  let active: ReturnType<typeof publish> | undefined
  let disposed = false
  const canOpen = allowance(1, 4)

  function receive(data: unknown) {
    if (disposed || !record(data)) return
    const size = Object.keys(data).length
    const { type, origin, key, localKey, code, playerId, id } = data
    if (type === 'internet-setup') {
      if (!setup && size === 4 && httpsOrigin(origin) && !origin.endsWith(':0') &&
          secret(key) && secret(localKey) && key !== localKey) setup = { type, origin, key, localKey }
      return
    }
    if (type === 'internet-close' && size === 1) return active?.stop()
    if (type === 'internet-renew' && size === 1) return active?.renew()
    if (type === 'internet-link' && size === 2 && typeof id === 'number' && id > 0 && Number.isSafeInteger(id)) {
      if (active) active.offer(id)
      else failed(report, id, 'unreachable')
      return
    }
    if (active || type !== 'internet-open' || size !== 3 || typeof code !== 'string' || !/^[A-Z0-9]{8}$/.test(code) ||
        typeof playerId !== 'string' || !/^[a-f0-9-]{36}$/.test(playerId)) return
    if (!setup) return off(report, 'refused')
    if (!canOpen()) return off(report, 'busy')
    const party = rooms.publish(code, playerId, setup.localKey, () => active?.stop())
    if (!party) return off(report, 'refused')
    try {
      active = publish(setup, code, revision, party, report, error => {
        active = undefined
        if (!disposed) off(report, error)
      }, options?.ca)
    } catch {
      party.close()
      off(report, 'unreachable')
    }
  }

  return {
    receive,
    close() {
      disposed = true
      active?.stop()
      setup = undefined
    }
  }
}

function publish(setup: Setup, code: string, revision: string, party: Publication, report: Report,
    ended: (error: Problem) => void, ca?: Buffer) {
  function dial(path: '/publish' | '/pipe', credential: string) {
    const options = {
      headers: { Authorization: 'Bearer ' + credential }, ca, rejectUnauthorized: true, followRedirects: false,
      handshakeTimeout: handshakeMs, closeTimeout: 2000, perMessageDeflate: false,
      maxPayload: path === '/publish' ? envelopeLimit : inputLimit + 16, maxFragments: 128, maxBufferedChunks: 512
    }
    return new WebSocket(setup.origin.replace('https:', 'wss:') + path, options)
  }

  const control = dial('/publish', setup.key)
  const offers = new Map<string, Offer>()
  const pipes = new Set<WebSocket>()
  const canReceive = allowance(24, 96)
  const canOffer = allowance(2, 8)
  let stopped = false
  let until: number | null = null
  let lease = setTimeout(() => stop('unreachable'), handshakeMs)
  let renewal: NodeJS.Timeout | undefined
  let ping: Buffer | undefined
  let pingAt = 0

  function status() {
    if (stopped) return
    const links: number[] = [], guests: string[] = []
    for (const offer of offers.values()) {
      if (offer.player) guests.push(offer.player)
      else if (offer.until) links.push(offer.until)
    }
    links.sort((a, b) => a - b)
    report({ type: 'internet-state', state: { state: until ? 'on' : 'connecting', error: null, links, guests, until } })
  }

  function stop(error: Problem = null, reason = sharingStopped) {
    if (stopped) return
    stopped = true
    clearTimeout(lease)
    clearTimeout(renewal)
    clearInterval(beat)
    for (const socket of [control, ...pipes]) {
      if (socket.readyState === WebSocket.OPEN && !error) socket.close(reason)
      else if (socket.readyState < WebSocket.CLOSING) socket.terminate()
    }
    party.close()
    ended(error ?? (reason === sharingExpired ? 'expired' : null))
  }

  function live() {
    if (stopped || !until) return false
    if (Date.now() < until) return true
    stop(null, sharingExpired)
    return false
  }

  function send(message: PublisherMessage) {
    if (stopped) return
    if (control.readyState !== WebSocket.OPEN || control.bufferedAmount > 32 * 1024) return stop('unreachable')
    control.send(JSON.stringify(message))
  }

  function offer(id: number) {
    if (!live()) return failed(report, id, 'unreachable')
    if (!canOffer()) return failed(report, id, 'busy')
    const slot = randomBytes(32).toString('base64url')
    const gate = party.offer(() => remove(slot, true))
    if (!gate) return failed(report, id, 'busy')
    offers.set(slot, { gate, request: id, timer: setTimeout(() => gate.revoke(), handshakeMs) })
    send({ type: 'offer', slot })
  }

  function remove(slot: string, notify: boolean) {
    const offer = offers.get(slot)
    if (!offer) return
    offers.delete(slot)
    clearTimeout(offer.timer)
    if (offer.request) failed(report, offer.request, notify ? 'unreachable' : 'busy')
    if (notify) send({ type: 'revoke', slot })
    else offer.gate.revoke()
    status()
  }

  function pair(offer: Offer, message: Extract<OperatorMessage, { type: 'pair' }>) {
    const { slot, pair, resume } = message
    if (offer.request || offer.candidate || !!offer.player !== resume || (offer.until && Date.now() >= offer.until)) {
      return send({ type: 'release', slot, pair })
    }
    const pipe = dial('/pipe', pair)
    offer.candidate = pipe
    pipes.add(pipe)
    const timeout = setTimeout(() => pipe.terminate(), handshakeMs)
    pipe.on('error', () => pipe.terminate())
    pipe.once('close', () => {
      clearTimeout(timeout)
      pipes.delete(pipe)
      if (offer.candidate !== pipe) return
      delete offer.candidate
      // An expired invitation may finish the join already in progress, never start another.
      if (!offer.player && !offer.until) return offer.gate.revoke()
      if (offers.has(slot)) send({ type: 'release', slot, pair })
    })
    pipe.once('open', () => {
      // If the lease just expired, live() has already closed this pipe with that reason.
      if (!live()) return
      if (!offers.has(slot) || !offer.gate.attach(pipe, resume, id => {
        clearTimeout(timeout)
        clearTimeout(offer.timer)
        delete offer.candidate
        delete offer.until
        offer.player = id
        send({ type: 'seated', slot, pair })
        status()
      })) pipe.terminate()
    })
  }

  function renew() {
    if (!live() || renewal || !party.eligible()) return
    renewal = setTimeout(() => stop('unreachable'), handshakeMs)
    send({ type: 'renew' })
  }

  function handle(message: OperatorMessage) {
    if (message.type === 'live' || message.type === 'renewed') {
      if (message.type === 'live' ? until !== null : !renewal || !live()) return stop('refused')
      clearTimeout(lease)
      clearTimeout(renewal)
      renewal = undefined
      until = Date.now() + message.ms
      lease = setTimeout(() => stop(null, sharingExpired), message.ms)
      return status()
    }
    if (!live()) return stop('refused')
    const { slot } = message
    const offer = offers.get(slot)
    if (!offer) return // An event can cross a local revocation.
    if (message.type === 'busy' || message.type === 'expired') return remove(slot, false)
    if (message.type === 'pair') return pair(offer, message)
    if (message.type !== 'offered' || !offer.request) return stop('refused')
    clearTimeout(offer.timer)
    const id = offer.request
    delete offer.request
    const ms = Math.min(message.ms, until! - Date.now())
    offer.until = Date.now() + ms
    offer.timer = setTimeout(() => {
      if (!offer.candidate) return offer.gate.revoke()
      // The in-flight pipe still has its original handshake deadline.
      delete offer.until
      status()
    }, ms)
    report({ type: 'internet-link', id, link: setup.origin + '/#guest=' + message.invite })
    status()
  }

  const beat = setInterval(() => {
    if (control.readyState !== WebSocket.OPEN || stopped) return
    if (ping) {
      if (performance.now() - pingAt >= handshakeMs) stop('unreachable')
      return
    }
    pingAt = performance.now()
    ping = randomBytes(8)
    control.ping(ping)
  }, 2000)
  control.on('pong', (nonce: Buffer) => { if (ping?.equals(nonce)) ping = undefined })
  control.once('open', () => send({ type: 'publish', code, revision }))
  control.once('unexpected-response', (request, response) => {
    const status = response.statusCode
    stop(status === 401 || status === 403 ? 'refused' :
      status === 409 || status === 429 || status === 503 ? 'busy' : 'unreachable')
    response.destroy()
    request.destroy()
  })
  control.on('message', (raw, binary) => {
    if (stopped) return
    const message = !binary && canReceive() && parseOperator(raw.toString())
    if (!message) return stop('refused')
    handle(message)
  })
  control.on('error', () => stop('unreachable'))
  control.once('close', code => {
    if (code === sharingExpired) return stop(null, sharingExpired)
    if (code === sharingStopped) return stop()
    stop(code === 4001 ? 'version' : code === 1008 ? 'refused' : code === 1013 ? 'busy' : 'unreachable')
  })
  status()
  return { offer, renew, stop }
}
