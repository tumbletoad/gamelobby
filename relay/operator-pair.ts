import { randomBytes } from 'node:crypto'
import { WebSocket, type RawData } from 'ws'
import type { Budget } from './operator-limits'
import { paired, sharingExpired, sharingStopped } from './wire'

export interface Allowance { messages: Budget; bytes: Budget }

export const randomSecret = () => randomBytes(32).toString('base64url')

export function hangup(socket: WebSocket | undefined, code: number) {
  if (socket?.readyState === WebSocket.OPEN) socket.close(code)
}

// Only a browser can discard its page (1001), and only a desktop can end its sharing.
// Whatever a side cannot mean is an interruption that the other may recover from.
function translate(code: number, meant: number[]) {
  if (code === 1000 || code === 1005) return 1000
  return meant.includes(code) ? code : 1012
}

/** One guest socket and the one desktop socket that was dialed for it. */
export class Pair {
  readonly id = randomSecret()
  timer?: NodeJS.Timeout
  /** One of the two sides is gone. */
  over = false
  private pipe?: WebSocket
  private probe?: Buffer
  private lastAnswer = 0
  private verdict?: number

  constructor(private readonly guest: WebSocket, private readonly up: Allowance, private readonly down: Allowance,
      private readonly ended: () => void) {
    guest.once('close', code => {
      hangup(this.pipe, translate(code, [1001, 1008, 1009]))
      this.finish()
    })
  }

  get attached() { return !!this.pipe }
  get waiting() { return !this.pipe && this.guest.readyState === WebSocket.OPEN }

  /** The desktop normally detects silence first. Its control link can survive a stalled pipe. */
  check(now: number) {
    if (this.pipe && !this.over && now - this.lastAnswer >= 12_000) this.end(1012)
  }

  attach(pipe: WebSocket) {
    this.pipe = pipe
    this.lastAnswer = performance.now()
    pipe.on('error', () => {})
    pipe.on('message', (data, binary) => this.forward(this.guest, data, binary, this.down))
    // The desktop measures the whole path. Only the browser's own Pong may answer its Ping.
    pipe.on('ping', nonce => {
      if (nonce.length !== 8 || this.probe || this.guest.readyState !== WebSocket.OPEN) return
      this.probe = nonce
      this.guest.ping(nonce)
    })
    this.guest.on('pong', nonce => {
      if (!this.probe?.equals(nonce)) return
      this.probe = undefined
      this.lastAnswer = performance.now()
      if (pipe.readyState === WebSocket.OPEN) pipe.pong(nonce)
    })
    pipe.once('close', code => {
      const said = translate(code, [1008, 1009, 4001, 4002, sharingExpired, sharingStopped])
      hangup(this.guest, said === 1000 || said === 1012 ? this.verdict ?? said : said)
      this.finish()
    })
    this.guest.send(paired)
  }

  receive(data: RawData, binary: boolean) {
    // Nothing may pass before the guest hears that a desktop is there.
    if (this.pipe) this.forward(this.pipe, data, binary, this.up)
    else this.end(1008)
  }

  /** Stops the guest now. The desktop's last words, such as a removal, can still be on their way. */
  drain(code: number) {
    this.verdict ??= code
    if (!this.pipe || this.pipe.readyState === WebSocket.CLOSED) hangup(this.guest, code)
    else hangup(this.pipe, 1000)
  }

  end(code: number) {
    hangup(this.guest, code)
    hangup(this.pipe, code)
  }

  private finish() {
    if (this.over) return
    this.over = true
    this.ended()
  }

  private forward(to: WebSocket, data: RawData, binary: boolean, allowed: Allowance) {
    if (to.readyState !== WebSocket.OPEN || !Buffer.isBuffer(data)) return
    if (!allowed.messages() || !allowed.bytes(data.length)) {
      // A game that sends too much loses pictures. A guest that does is a flood.
      return binary && to === this.guest ? undefined : this.end(1008)
    }
    if (to.bufferedAmount > 512 * 1024) return to.terminate()
    // Prefer a gap to adding obsolete snapshots to a congested stream.
    if (binary && to.bufferedAmount > 32 * 1024) return
    to.send(data, { binary })
  }
}
