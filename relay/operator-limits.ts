import type { Socket } from 'node:net'

export type Budget = (cost?: number) => boolean

/** Refills against the monotonic clock. A refused request takes nothing from the budget. */
export function budget(perSecond: number, burst: number): Budget {
  let left = burst
  let last = performance.now()
  return (cost = 1) => {
    const now = performance.now()
    left = Math.min(burst, left + (now - last) * perSecond / 1000)
    last = now
    if (cost > left) return false
    left -= cost
    return true
  }
}

/** An IPv6 subscriber controls at least a /64, so its addresses count as one source. */
export function household(address = '') {
  if (!address.includes(':')) return address
  if (address.startsWith('::ffff:')) return address.slice(7) // IPv4 on a dual-stack listener
  const [start, end] = address.split('::').map(part => part ? part.split(':') : [])
  return [...start, ...Array(8 - start.length - (end?.length ?? 0)).fill('0'), ...end ?? []].slice(0, 4).join(':')
}

export interface Source {
  open: number
  seen: number
  connects: Budget
  requests: Budget
  /** Admissions and WebSocket upgrades. */
  attempts: Budget
  /** Public files. A guest's own files count against that guest. */
  bytes: Budget
}

/** A whole party can share one address, and each browser opens about eight connections. */
export function trackSources(party: number) {
  const each = 32 + 8 * party
  const sources = new Map<string, Source>()
  const sockets = new Set<Socket>()
  const sweep = setInterval(() => {
    for (const [key, { open, seen }] of sources) {
      if (!open && performance.now() - seen > 120_000) sources.delete(key)
    }
  }, 30_000)
  sweep.unref()

  return {
    accept(socket: Socket) {
      const key = household(socket.remoteAddress)
      const source = sources.get(key) ?? {
        open: 0, seen: performance.now(),
        connects: budget(16, 4 * each), requests: budget(100, 1000),
        attempts: budget(8, 32 + 16 * party), bytes: budget(2 ** 20, 2 ** 25)
      }
      if (sources.size < 4096) sources.set(key, source)
      if (!sources.has(key) || sockets.size >= 8 * each || source.open >= each || !source.connects()) {
        return void socket.destroy()
      }
      source.open++
      sockets.add(socket)
      socket.once('close', () => {
        source.open--
        source.seen = performance.now()
        sockets.delete(socket)
      })
    },
    of: (socket: Socket) => sources.get(household(socket.remoteAddress)),
    close() {
      clearInterval(sweep)
      for (const socket of sockets) socket.destroy()
    }
  }
}
