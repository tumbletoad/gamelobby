import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { AuthorityFactory } from '../../sdk/authority'
import { allowance, type Match } from '../../shared/protocol'
import { PortBudget } from './port'
import { simulation, type Failure, type Report, type ReportToHost, type Request, type Stall } from './simulation'
import type { TimerReceipt } from './timer'

export type Dispatch = (request: Request | { type: 'handoff' }) => void
export type AuthoritySource = AuthorityFactory | URL | ReadonlyMap<string, URL>
type Problem = Failure | 'roster' | 'scores' | 'result'

const reasons: Record<Problem, string> = {
  startup: 'Could not load or create the authority.',
  start: 'Could not start the simulation clock.',
  spectators: 'Could not change the spectator stream.',
  input: 'The authority threw while processing input.',
  tick: 'The simulation step failed.',
  disconnect: 'The disconnect handler failed.',
  reconnect: 'The reconnect handler failed.',
  stop: 'The dispose handler failed.',
  worker: 'The authority worker stopped unexpectedly.',
  timeout: 'The authority did not respond within eight seconds.',
  roster: 'Invalid computer roster or practice flag.',
  scores: 'Ignored invalid player or team scores.',
  result: 'Invalid final scores, stats or winner.'
}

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
  private readonly worker: URL
  private readonly timer?: (captain: string) => TimerReceipt | undefined
  private readonly logged = new WeakMap<Match, Set<Problem>>()
  private readonly allowLog = allowance(0.5, 8)

  constructor(source: AuthoritySource, games: readonly { id: string }[], timer?: (captain: string) => TimerReceipt | undefined,
      worker?: URL) {
    this.timer = timer
    this.worker = worker ? new URL(localFile(worker)) : new URL('./worker.mjs', import.meta.url)
    // Snapshot the registry at startup. Neither a subsequent mutation nor a client can add a module.
    this.source = typeof source === 'function' ? source :
      new Map(games.map(({ id }) => [id, localFile(source instanceof URL ? source : source.get(id))]))
  }

  /** A game can throw player input in an exception. Only log known labels and public catalog IDs. */
  warn(match: Match, problem: Problem, tick?: number, stall?: Stall, detail?: string) {
    const seen = this.logged.get(match) ?? new Set<Problem>()
    if (seen.has(problem) || !this.allowLog()) return
    seen.add(problem)
    this.logged.set(match, seen)
    const id = (value: string) => /^[a-z0-9._-]{1,64}$/i.test(value) ? value : '?'
    const where = id(match.gameId) + '/' + id(match.mapId)
    const when = Number.isSafeInteger(tick) ? (stall ? ' last reported tick ' : ' at tick ') + tick : ''
    const timing = stall ? ' Silence ' + stall.silenceMs + ' ms. Longest reported step gap ' +
      stall.longestStepMs + ' ms. Longest host check gap ' + stall.longestHostCheckMs + ' ms.' : ''
    const debug = process.env.GAMELOBBY_DEBUG === '1' && detail ? ' ' + detail : ''
    console.warn('[GameLobby] ' + where + when + ' — ' + reasons[problem] + timing + debug)
  }

  open(match: Match, notify: ReportToHost, partyHost = match.hostId): Dispatch | undefined {
    if (this.active >= this.limit) return
    const source = typeof this.source === 'function' ? this.source : this.source.get(match.gameId)
    if (!source) return
    this.active++
    let closed = false
    let spectators = false
    let last = performance.now()
    let checked = last
    let longestHostCheckMs = 0
    let longestStepMs = 0
    let reportedTick = 0
    let deferred = false
    let online = false
    const failed = (operation: Failure) => { if (!closed) notify({ type: 'failed', operation }) }
    const check = setInterval(() => {
      const now = performance.now()
      const gap = now - checked
      checked = now
      longestHostCheckMs = Math.max(longestHostCheckMs, Math.round(gap))
      if (closed || now - last <= 8000) return
      // When the whole machine wakes, this interval can run before queued
      // worker messages. Give them one poll cycle, never an unlimited grace.
      if (gap > 2000 && !deferred) {
        deferred = true
        return
      }
      notify({ type: 'failed', operation: 'timeout', tick: reportedTick,
        stall: { silenceMs: Math.round(now - last), longestStepMs, longestHostCheckMs } })
    }, 1000)
    const receive = (report: Report) => {
      if (report.type === 'failed' && report.operation === 'stop') this.warn(match, 'stop', report.tick, undefined, report.detail)
      if (closed || (report.type === 'spectators' && !spectators)) return
      if (report.type === 'online') online = true
      if (report.type === 'online' || report.type === 'alive') {
        last = performance.now()
        deferred = false
      }
      if (report.type === 'alive') {
        longestStepMs = Math.max(longestStepMs, report.longestStepMs)
        reportedTick = report.tick
      } else notify(report)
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
          if (request.type === 'handoff') return
          local(request.type === 'input' ? { ...request, payload: new Uint8Array(request.payload) } : request)
          if (request.type === 'stop') this.active--
        }
      } else {
        const budget = new PortBudget(match.players)
        const worker = new Worker(this.worker, {
          workerData: { match, url: source, pending: budget.pending, timer: this.timer?.(partyHost) },
          resourceLimits: { maxOldGenerationSizeMb: 256 }
        })
        worker.on('message', (report: Report) => {
          if (report.type === 'data') budget.received('snapshot', report.playerId)
          if (report.type === 'spectators') budget.received('spectators')
          receive(report)
        })
        const stopped = () => failed(online ? 'worker' : 'startup')
        worker.on('error', stopped)
        worker.on('exit', () => { this.active--; stopped() })
        post = request => {
          if (request.type === 'input') {
            if (!budget.claim('input', request.id)) return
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
      queueMicrotask(() => failed('startup'))
      return () => { closed = true }
    }
    return request => {
      if (closed) return
      if (request.type === 'spectators') spectators = request.active === true
      if (request.type === 'stop') {
        closed = true
        clearInterval(check)
      }
      post(request)
    }
  }
}
