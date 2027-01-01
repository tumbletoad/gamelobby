import type { Socket } from 'node:net'

export type Budget = (cost?: number, preload?: boolean) => boolean

/** A refused request takes nothing, including when a second limit turns it down. */
export function budget(perSecond: number, burst: number, perRequest?: Budget, reserve = 0): Budget {
  let left = burst
  let last = performance.now()
  return (cost = 1, preload = false) => {
    const now = performance.now()
    left = Math.min(burst, left + (now - last) * perSecond / 1000)
    last = now
    if (cost + (preload ? reserve : 0) > left || (perRequest && !perRequest(1, preload))) return false
    left -= cost
    return true
  }
}

/** Price a GET in decoded bytes and a HEAD at zero bytes. Both cost one request.
 * Allow three cold downloads per seat. Preloads must leave one release
 * available, up to the existing request ceiling for large libraries. */
export function downloadBudget(releaseBytes: number, routes: number) {
  const requests = budget(100, Math.min(4096, Math.max(1000, 3 * routes)), undefined, routes)
  return budget(2 ** 18, 3 * releaseBytes, requests, releaseBytes)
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
  /** Public pages, admissions and requests without access to an exact private route. */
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
        // One admission and one upgrade per guest, with spare attempts for reconnects.
        attempts: budget(8, 32 + 2 * party), bytes: budget(2 ** 20, 2 ** 25)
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
