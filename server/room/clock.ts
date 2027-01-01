/** Advance by whole steps against absolute deadlines, without replaying a long machine sleep. */
export class TickClock {
  private readonly step: number
  private readonly burst: number
  private next: number
  private aligned = false

  constructor(rate: number, now: number) {
    if (!Number.isInteger(rate) || rate < 1 || rate > 240) throw new RangeError('Invalid simulation rate')
    this.step = 1000 / rate
    this.burst = Math.max(1, Math.ceil(rate / 20))
    this.next = now + this.step
  }

  due(now: number): number {
    if (now < this.next) return 0
    const steps = 1 + Math.floor((now - this.next) / this.step)
    if (steps > this.burst) {
      this.next = now + this.step
      this.aligned = false
    } else this.next += steps * this.step
    return Math.min(steps, this.burst)
  }

  delay(now: number): number {
    return Math.max(1, Math.floor(this.next - now))
  }

  // Called after due(). Put deadlines halfway between regular wakeups so a
  // little jitter cannot alternate between zero and two steps. Only delay.
  align(now: number) {
    // Keep this phase across short interruptions. Delaying on each recovery
    // would slowly lose simulation time even with no long suspensions.
    if (this.aligned) return
    const midpoint = now + this.step / 2
    this.next = this.next <= midpoint ? midpoint : midpoint + this.step
    this.aligned = true
  }
}

/** Only a hint to check the clock. Neither time nor a step count comes from the source. */
export type WakeSource = (pulse: () => void, fallback: () => void) => (() => void) | undefined

export function startClock(rate: number, advance: (tick: number) => void, failed: (error: unknown) => void,
    source?: WakeSource) {
  const clock = new TickClock(rate, performance.now())
  let tick = 0, running = true
  let timer: NodeJS.Timeout | undefined
  let release: (() => void) | undefined
  function stop() {
    if (!running) return
    running = false
    clearTimeout(timer)
    release?.()
  }
  function pump(now: number) {
    try {
      const count = clock.due(now)
      for (let i = 0; i < count && running; i++) advance(++tick)
    } catch (error) {
      stop()
      failed(error)
    }
  }
  function ordinary() {
    pump(performance.now())
    if (running) timer = setTimeout(ordinary, clock.delay(performance.now()))
  }
  function pulse() {
    if (!running) return
    const now = performance.now()
    if (!timer) return pump(now)
    clearTimeout(timer)
    timer = undefined
    pump(now)
    clock.align(now)
  }
  function fallback() {
    if (!running || timer) return
    // The usual catch-up cap also applies when the signal goes quiet.
    pump(performance.now())
    if (running) timer = setTimeout(ordinary, clock.delay(performance.now()))
  }
  timer = setTimeout(ordinary, clock.delay(performance.now()))
  if (rate === 120 && source) {
    try { release = source(pulse, fallback) } catch { fallback() }
  }
  return stop
}
