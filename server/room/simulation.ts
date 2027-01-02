import type { AuthorityFactory } from '../../sdk/authority'
import { allowance, record, snapshotLimit, spectatorLimit, type Match, type RoundInfo, type Scores } from '../../shared/protocol'
import { startClock, type WakeSource } from './clock'
import { exceptionDetail } from './diagnostic'

export type Request =
  | { type: 'start' | 'stop' }
  | { type: 'spectators'; active: boolean }
  | { type: 'input'; id: string; payload: Uint8Array; rttMs: number }
  | { type: 'disconnect' | 'reconnect'; id: string }

export type Failure = Request['type'] | 'startup' | 'tick' | 'worker' | 'timeout'
export interface Stall {
  silenceMs: number
  longestStepMs: number
  longestHostCheckMs: number
}

export type Report =
  | ({ type: 'online' } & RoundInfo)
  | { type: 'alive'; tick: number; longestStepMs: number }
  | { type: 'failed'; operation: Failure; tick?: number; stall?: Stall; detail?: string }
  | { type: 'data'; payload: Uint8Array; playerId?: string }
  | { type: 'spectators'; payload: Uint8Array }
  | { type: 'update'; scores: Scores; teamScores: Scores }
  | { type: 'finish'; scores: Scores; teamScores: Scores; winner: string | null; stats?: Record<string, Scores> }

export type ReportToHost = (report: Report) => void

/** The only adapter that calls the game. Production runs it inside a dedicated Node worker. */
export function simulation(factory: AuthorityFactory, match: Match, emit: ReportToHost, bundle?: string, wake?: WakeSource) {
  let stop: (() => void) | undefined
  let ended = false
  let disposed = false
  let spectators = false
  // Keep the same allowance across subscriptions. Two credits absorb scheduling jitter.
  const allowSpectators = allowance(20, 2)
  function end() {
    ended = true
    const cancel = stop
    stop = undefined
    cancel?.()
  }
  let lastScore = -Infinity
  let pending: Extract<Report, { type: 'update' }> | undefined
  function flush() {
    if (!pending || !stop) return
    const now = performance.now()
    if (now - lastScore < 500) return
    lastScore = now
    emit(pending)
    pending = undefined
  }
  const game = factory(match, {
    send(payload, playerId) {
      if (!stop || !(payload instanceof Uint8Array) || payload.length < 1 || payload.length > snapshotLimit) return
      // Copy only the active view. Games may reuse a much larger encoding buffer.
      emit({ type: 'data', payload: new Uint8Array(payload), playerId })
    },
    get spectators() { return spectators && !!stop },
    sendSpectators(payload) {
      if (!spectators || !stop || !(payload instanceof Uint8Array) ||
          payload.length < 1 || payload.length > spectatorLimit || !allowSpectators()) return
      emit({ type: 'spectators', payload: new Uint8Array(payload) })
    },
    update(scores, teamScores = {}) {
      if (!stop) return
      // Preserve malformed values for validation. Spreading a Map or null
      // into an object would silently turn it into an empty score update.
      pending = { type: 'update', scores: record(scores) ? { ...scores } : scores,
        teamScores: record(teamScores) ? { ...teamScores } : teamScores }
      flush()
    },
    finish(scores, teamScores = {}, winner = null, stats) {
      if (!stop) return
      end()
      emit({ type: 'finish', scores, teamScores, winner, stats })
    }
  })
  // Both host transports clone synchronously, before the game can change its roster.
  emit({ type: 'online', computerPlayers: game.computerPlayers, practice: game.practice })
  let current = 0
  const failed = (operation: Failure, error: unknown) => {
    end()
    emit({ type: 'failed', operation, tick: current, detail: exceptionDetail(error, bundle) })
  }

  return (request: Request) => {
    if (disposed || (ended && request.type !== 'stop')) return
    try {
      if (request.type === 'stop') {
        disposed = true
        end()
        game.dispose?.()
      } else if (request.type === 'spectators') {
        spectators = request.active === true
      } else if (request.type === 'start' && !stop) {
        let lastSignal = performance.now()
        let lastStep = lastSignal
        let longest = 0
        stop = startClock(game.tickRate, tick => {
          current = tick
          game.tick(tick)
          flush()
          // Catch-up is bounded, so simulated seconds can stretch under load.
          // Use elapsed time but only signal after a step actually completed.
          const now = performance.now()
          longest = Math.max(longest, now - lastStep)
          lastStep = now
          if (now - lastSignal >= 1000) {
            emit({ type: 'alive', tick, longestStepMs: Math.round(longest) })
            longest = 0
            lastSignal = now
          }
        }, error => failed('tick', error), wake)
      } else if (stop) {
        if (request.type === 'input') game.input(request.id, request.payload, request.rttMs)
        if (request.type === 'disconnect') game.disconnect?.(request.id)
        if (request.type === 'reconnect') game.reconnect?.(request.id)
      }
    } catch (error) {
      failed(request.type, error)
    }
  }
}
