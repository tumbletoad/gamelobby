import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { WebSocket } from 'ws'
import { stateLimit } from '../../shared/protocol'
import type { Peer } from './party'

/** HTTP and WebSocket requests must target a name this host expects, even without an Origin. */
export function allowedHost(host: string | undefined, extraNames: readonly string[] = []): boolean {
  if (!host || host.length > 259) return false
  const parsed = /^(?:\[([a-f0-9:.]+)\]|([a-z0-9.-]+))(?::([0-9]{1,5}))?$/i.exec(host)
  if (!parsed) return false
  const [, ipv6, hostname, port] = parsed
  if (port && (Number(port) < 1 || Number(port) > 65535)) return false
  if (ipv6) return isIP(ipv6) === 6
  const name = hostname.toLowerCase()
  if (name === 'localhost' || isIP(name) === 4) return true
  return name.length <= 253 && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    extraNames.some(allowed => name === allowed.toLowerCase())
}

// TLS can terminate upstream. Compare the browser's authority to the preserved Host.
export function allowedOrigin({ headers: { origin, host } }: IncomingMessage, extraNames: readonly string[] = []): boolean {
  if (!allowedHost(host, extraNames)) return false
  if (origin === undefined) return true
  const url = URL.parse(origin)
  if (!url || url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) return false
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  return url.host === host?.toLowerCase() ||
    (!url.port && url.host + ':' + defaultPort === host?.toLowerCase())
}

/** Small bursts absorb packets released together after a stall. */
export function allowance(perSecond: number, burst: number) {
  let tokens = burst
  let last = performance.now()
  return () => {
    const now = performance.now()
    tokens = Math.min(burst, tokens + (now - last) * perSecond / 1000)
    last = now
    if (tokens < 1) return false
    tokens--
    return true
  }
}

export function link(socket: WebSocket): Peer {
  let lastWrite = performance.now()
  const peer: Peer = {
    rtt: null,
    close(code) { socket.close(code) },
    write(message) {
      if (socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 512 * 1024) return socket.terminate()
      if (message instanceof Uint8Array) {
        // Prefer a gap to adding obsolete snapshots to a congested stream.
        if (socket.bufferedAmount > 32 * 1024) return
        socket.send(message)
      } else {
        const text = JSON.stringify(message)
        if (Buffer.byteLength(text) > stateLimit) return socket.close(1009)
        socket.send(text)
      }
      lastWrite = performance.now()
    }
  }

  let probe: Buffer | undefined
  let sentAt = 0
  function heartbeat() {
    if (socket.readyState !== WebSocket.OPEN) return
    const now = performance.now()
    if (now - lastWrite >= 3500) peer.write({ type: 'pulse' })
    if (probe) {
      if (now - sentAt >= 8000) socket.terminate()
      return
    }
    probe = randomBytes(8)
    sentAt = now
    socket.ping(probe)
  }
  socket.on('pong', (nonce: Buffer) => {
    if (!probe?.equals(nonce)) return
    probe = undefined
    const sample = Math.max(0, performance.now() - sentAt)
    peer.rtt = peer.rtt === null ? sample : peer.rtt + 0.25 * (sample - peer.rtt)
  })
  heartbeat()
  const timer = setInterval(heartbeat, 2000)
  socket.once('close', () => clearInterval(timer))
  return peer
}
