/** Advance by whole steps against absolute deadlines, without replaying a long machine sleep. */
export class TickClock {
  private readonly step: number
  private readonly burst: number
  private next: number

  constructor(rate: number, now: number) {
    if (!Number.isInteger(rate) || rate < 1 || rate > 240) throw new RangeError('Invalid simulation rate')
    this.step = 1000 / rate
    this.burst = Math.max(1, Math.ceil(rate / 20))
    this.next = now + this.step
  }

  due(now: number): number {
    if (now < this.next) return 0
    const steps = 1 + Math.floor((now - this.next) / this.step)
    this.next = steps > this.burst ? now + this.step : this.next + steps * this.step
    return Math.min(steps, this.burst)
  }

  delay(now: number): number {
    return Math.max(1, Math.floor(this.next - now))
  }
}

export function startClock(rate: number, advance: (tick: number) => void, failed: (error: unknown) => void) {
  const clock = new TickClock(rate, performance.now())
  let tick = 0
  let timer: NodeJS.Timeout | undefined
  function wake() {
    try {
      const count = clock.due(performance.now())
      for (let i = 0; i < count && timer; i++) advance(++tick)
      if (timer) timer = setTimeout(wake, clock.delay(performance.now()))
    } catch (error) {
      failed(error)
    }
  }
  timer = setTimeout(wake, clock.delay(performance.now()))
  return () => {
    clearTimeout(timer)
    timer = undefined
  }
}
