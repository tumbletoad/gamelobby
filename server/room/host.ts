import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { AuthorityFactory } from '../../sdk/authority'
import type { Match } from '../../shared/protocol'
import { simulation, type Report, type ReportToHost, type Request } from './simulation'

export type Dispatch = (request: Request) => void
export type AuthoritySource = AuthorityFactory | URL | ReadonlyMap<string, URL>

function localFile(url: URL | undefined): string {
  if (!(url instanceof URL) || url.protocol !== 'file:' || url.host || url.search || url.hash ||
      url.pathname.startsWith('//') || fileURLToPath(url).includes('\0')) {
    throw new Error('Each game needs a reviewed local authority file.')
  }
  return url.href
}

/** Reserve CPU for networking and downloads. A match can never pick its own module. */
export class Host {
  private active = 0
  private readonly limit = Math.max(1, Math.min(8, availableParallelism() - 1))

  private readonly source: AuthorityFactory | ReadonlyMap<string, string>

  constructor(source: AuthoritySource, games: readonly { id: string }[]) {
    // Snapshot the registry at startup. Neither a subsequent mutation nor a client can add a module.
    this.source = typeof source === 'function' ? source :
      new Map(games.map(({ id }) => [id, localFile(source instanceof URL ? source : source.get(id))]))
  }

  open(match: Match, notify: ReportToHost): Dispatch | undefined {
    if (this.active >= this.limit) return
    const source = typeof this.source === 'function' ? this.source : this.source.get(match.gameId)
    if (!source) return
    this.active++
    let closed = false
    let last = performance.now()
    const failed = () => { if (!closed) notify({ type: 'failed' }) }
    const check = setInterval(() => {
      if (performance.now() - last > 8000) failed()
    }, 1000)
    const receive = (report: Report) => {
      if (closed) return
      if (report.type === 'online' || report.type === 'alive') last = performance.now()
      if (report.type !== 'alive') notify(report)
    }
    let post: Dispatch
    try {
      if (typeof source === 'function') {
        // Tests can supply an in-process factory under the same copy and lifecycle rules.
        const local = simulation(source, structuredClone(match), report => {
          const message = structuredClone(report)
          queueMicrotask(() => receive(message))
        })
        post = request => {
          local(request.type === 'input' ? { ...request, payload: new Uint8Array(request.payload) } : request)
          if (request.type === 'stop') this.active--
        }
        queueMicrotask(() => receive({ type: 'online' }))
      } else {
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
          workerData: { match, url: source },
          resourceLimits: { maxOldGenerationSizeMb: 256 }
        })
        worker.on('message', receive)
        worker.on('error', failed)
        worker.on('exit', () => { this.active--; failed() })
        post = request => {
          if (request.type === 'input') {
            // A ws Buffer can share a larger slab with unrelated messages.
            const payload = new Uint8Array(request.payload)
            worker.postMessage({ ...request, payload }, [payload.buffer])
          } else {
            worker.postMessage(request)
          }
          if (request.type === 'stop') {
            const force = setTimeout(() => { void worker.terminate() }, 500)
            worker.once('exit', () => clearTimeout(force))
          }
        }
      }
    } catch {
      clearInterval(check)
      this.active--
      queueMicrotask(failed)
      return () => { closed = true }
    }
    return request => {
      if (closed) return
      if (request.type === 'stop') {
        closed = true
        clearInterval(check)
      }
      post(request)
    }
  }
}
