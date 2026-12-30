export interface Conditions {
  /** Round trip before jitter. The optional uplink duration allows asymmetric paths. */
  rttMs: number
  uplinkMs?: number
  jitterMs?: number
  /** Independent application packet probabilities, each in [0, 1]. */
  loss?: number
  duplicate?: number
  ordered?: boolean
  /** Omit direction to interrupt both ways. */
  stalls?: { startMs: number; durationMs: number; mode: 'drop' | 'hold'; direction?: 'uplink' | 'downlink' }[]
  fps?: number
}

interface Delivery {
  index: number
  sent: number
  at: number
  payload: Uint8Array
}

export function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
}

/** A seeded one-way application link. An ordered hold models a stream stall, not TCP retransmission. */
export class Link {
  private queue: Delivery[] = []
  private lastDue = 0
  private lastNew = 0
  private newest = -1
  private sent = 0
  private bytes = 0
  private largest = 0
  private dropped = 0
  private duplicated = 0
  private stale = 0
  private latency: number[] = []
  private gaps: number[] = []
  private readonly base: number
  private seed: number
  private readonly path: Conditions

  constructor(seed: number, path: Conditions, uplink: boolean) {
    this.seed = seed
    const { rttMs, uplinkMs = rttMs / 2, jitterMs = 0, loss = 0, duplicate = 0, stalls = [] } = path
    if (![rttMs, uplinkMs, jitterMs, loss, duplicate].every(n => Number.isFinite(n) && n >= 0) ||
        uplinkMs > rttMs || loss > 1 || duplicate > 1 ||
        stalls.some(s => !Number.isFinite(s.startMs + s.durationMs) || s.startMs < 0 || s.durationMs < 0)) {
      throw new RangeError('Invalid network conditions')
    }
    const direction = uplink ? 'uplink' : 'downlink'
    this.path = { ...path, stalls: stalls.filter(s => !s.direction || s.direction === direction) }
    this.base = uplink ? uplinkMs : rttMs - uplinkMs
  }

  private random() {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0
    return this.seed / 4294967296
  }

  send(payload: Uint8Array, now: number) {
    const { loss = 0, duplicate = 0, jitterMs = 0, ordered, stalls = [] } = this.path
    const index = this.sent++
    this.bytes += payload.length
    this.largest = Math.max(this.largest, payload.length)
    const stall = stalls.find(s => s.startMs <= now && now < s.startMs + s.durationMs)
    if (stall?.mode === 'drop' || this.random() < loss) {
      this.dropped++
      return
    }
    const copies = this.random() < duplicate ? 2 : 1
    this.duplicated += copies - 1
    for (let i = 0; i < copies; i++) {
      const travel = Math.max(0, this.base + (2 * this.random() - 1) * jitterMs)
      let at = (stall ? stall.startMs + stall.durationMs : now) + travel
      if (ordered) at = Math.max(at, this.lastDue)
      this.lastDue = at
      let pos = this.queue.length
      while (pos && this.queue[pos - 1].at > at) pos--
      this.queue.splice(pos, 0, { index, sent: now, at, payload: new Uint8Array(payload) })
    }
  }

  get due() { return this.queue[0]?.at ?? Infinity }

  deliver(now: number, receive: (payload: Uint8Array) => void) {
    while (this.due <= now) {
      const { payload, index, at, sent } = this.queue.shift()!
      this.latency.push(at - sent)
      if (index <= this.newest) this.stale++
      else {
        if (this.newest !== -1) this.gaps.push(at - this.lastNew)
        this.lastNew = at
        this.newest = index
      }
      receive(payload)
    }
  }

  report() {
    return {
      sent: this.sent, payloadBytes: this.bytes, maxPayloadBytes: this.largest,
      delivered: this.latency.length, dropped: this.dropped, duplicated: this.duplicated,
      stale: this.stale, pending: this.queue.length, delayMs: distribution(this.latency), gapMs: distribution(this.gaps)
    }
  }
}
