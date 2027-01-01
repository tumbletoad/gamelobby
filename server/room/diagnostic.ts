import { types } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { statColumns, type Game, type MapDefinition } from '../../sdk/catalog.ts'
import { record, scoreRoster, validScores, type Result } from '../../shared/protocol'

const known = [TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, AggregateError, Error]

/** Do not read name, message, cause, custom stack strings or player-controlled properties.
 * V8 can give the isolated worker a position in the exact registered bundle. */
export function exceptionDetail(error: unknown, bundle?: string): string | undefined {
  if (process.env.GAMELOBBY_DEBUG !== '1') return
  if (!types.isNativeError(error)) return 'Non-Error exception.'
  const kind = known.find(k => Object.getPrototypeOf(error) === k.prototype)?.name ?? 'Error'
  if (!bundle || isMainThread) return kind
  const previous = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  let position = ''
  try {
    const format: typeof Error.prepareStackTrace = (exception, frames) => {
      if (exception !== error) return ''
      const location = frames.find(f => f.getFileName() === bundle && !f.isEval())
      const line = location?.getLineNumber(), column = location?.getColumnNumber()
      if (line && column) position = ' in the authority bundle at ' + line + ':' + column
      return ''
    }
    if (!Reflect.defineProperty(Error, 'prepareStackTrace', { value: format, configurable: true })) return kind
    // Invoke the runtime's accessor directly. A thrown object may replace its own.
    Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get?.call(error)
  } catch {
    // Some runtimes omit structured stack frames.
  } finally {
    if (previous) Reflect.defineProperty(Error, 'prepareStackTrace', previous)
    else Reflect.deleteProperty(Error, 'prepareStackTrace')
  }
  return kind + position
}

/** Explain an already rejected result locally. Only IDs from the public manifest are safe to print. */
export function resultDetail(result: Result, game: Game, map: MapDefinition): string | undefined {
  if (process.env.GAMELOBBY_DEBUG !== '1') return
  const players = scoreRoster(result.match, result)
  if (!validScores(result.scores, players)) return 'Check player score IDs and values.'
  if (!validScores(result.teamScores, map.teams)) return 'Check team score IDs and values.'
  if (result.winner !== null && (result.practice ||
      ![...players, ...map.teams].some(p => p.id === result.winner))) return 'Check the winner ID or practice flag.'
  if (!record(result.stats)) return 'Expected player stats grouped by ID.'
  const columns = statColumns(game, map)
  for (const [id, values] of Object.entries(result.stats)) {
    if (!players.some(p => p.id === id)) return 'Stats refer to an unknown player.'
    if (!record(values)) return 'Expected an object of stats for each player.'
    for (const [index, [key, value]] of Object.entries(values).entries()) {
      const stat = columns.find(s => s.id === key)
      if (!stat) return 'Undeclared stat at position ' + (index + 1) + '. Check game.json.'
      if (!Number.isFinite(value)) return 'Expected a finite value for stat ' +
        (/^[a-z0-9_-]{1,48}$/i.test(stat.id) ? stat.id : '#' + (index + 1)) + '.'
    }
  }
}
