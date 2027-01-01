import { statColumns, statLimit, type Catalog, type Stat } from '../sdk/catalog'
import type { Result } from '../shared/protocol'
import { findGame, findMap, modeName } from './rules'
import { offKey, roundPrefix as prefix, store, type Changes, type Store } from './store'

const outcomes = ['won', 'lost', 'draw', 'practice'] as const

/** One finished round as its player remembers it. It names no party, no friend and no host. */
export interface Round {
  at: number
  game: string
  map: string
  /** Absent on a map that does not name its only one, and in rounds from before there were any. */
  mode?: string
  outcome: (typeof outcomes)[number]
  score: number
  stats: Kept[]
}

type Kept = { label: string; value: number; format?: Stat['format'] }
/** A plain number has no format at all, so rounds from before there were any still read as they were written. */
const kept = ({ label, value, format }: Kept): Kept => format === 'percent' ? { label, value, format } : { label, value }

// Every round is an entry of its own, and so is the choice to keep none. Windows of one browser
// never write back what they read, so a round, a deletion and a choice cannot undo each other.
const limit = 50
// As the game manifest allows them, in whole characters. Some take two places in a string.
const labelLimit = 80

export function roundOf(catalog: Catalog, { match, winner, scores, stats, practice }: Result, selfId: string, at: number): Round | null {
  const self = match.players.find(player => player.id === selfId)
  const game = findGame(catalog, match.gameId)
  const map = findMap(catalog, match)
  if (!self || !game || !map) return null
  const own = stats?.[selfId] ?? {}
  const mode = modeName(map, match.modeId)
  return {
    at, game: game.name, map: map.name, ...mode !== undefined && { mode }, score: scores[selfId] ?? 0,
    outcome: practice ? 'practice' : winner === null ? 'draw' : winner === selfId || winner === self.team ? 'won' : 'lost',
    // A game may leave out what does not apply, such as the time of someone who never finished. That is no zero.
    stats: statColumns(game, map).flatMap(({ id, label, format }) => {
      const value = own[id]
      return value === undefined ? [] : [kept({ label, value, format })]
    })
  }
}

export const roundKeys = (from: Store = store) => from.keys().filter(key => key.startsWith(prefix))

/** Whether a storage event concerns the history. Without a key everything was cleared. */
export const isHistory = (key: string | null) => key === null || key === offKey || key.startsWith(prefix)

// Storage can be blocked, edited or written by another version. Keep only what this version would write itself.
type Entry = { key: string; round: Round }
export function stored(from: Store = store, names = roundKeys(from)): Entry[] {
  return names.flatMap(key => {
    const text = from.get(key) ?? ''
    const round = readRound(text)
    return round && JSON.stringify(round) === text ? [{ key, round }] : []
  })
}

export const newest = (rounds: Entry[]) => rounds.sort((a, b) => b.round.at - a.round.at).slice(0, limit)
export const drop = (keys: string[]): Changes => Object.fromEntries(keys.map(key => [key, null]))

/** Newest first. */
export function loadRounds(): Round[] {
  try {
    return newest(stored()).map(({ round }) => round)
  } catch {
    return []
  }
}

const labelled = (text: unknown) => typeof text === 'string' && text.length <= 2 * labelLimit && [...text].length <= labelLimit

function readRound(text: string): Round | null {
  try {
    const { at, game, map, mode, outcome, score, stats }: Round = JSON.parse(text)
    if (!Number.isFinite(at) || Math.abs(at) >= 8.64e15 || !Number.isFinite(score) || !labelled(game) || !labelled(map) || mode !== undefined && !labelled(mode) ||
      !outcomes.includes(outcome) || !Array.isArray(stats) || stats.length > statLimit ||
      !stats.every(stat => labelled(stat?.label) && Number.isFinite(stat.value))) return null
    return { at, game, map, ...mode !== undefined && { mode }, outcome, score, stats: stats.map(kept) }
  } catch {
    return null
  }
}

/** False when it was not kept. */
export function addRound({ at, game, map, mode, outcome, score, stats }: Round): boolean {
  try {
    store.change({ [prefix + at + '.' + Math.random().toString(36).slice(2)]: JSON.stringify({ at, game, map, mode, outcome, score, stats }) })
    // Only what this look found may go. Another window can add a round meanwhile.
    const seen = roundKeys()
    const kept = new Set(newest(stored(store, seen)).map(({ key }) => key))
    const surplus = seen.filter(key => !kept.has(key))
    if (surplus.length) store.change(drop(surplus))
    return true
  } catch {
    return false
  }
}

/** False when some rounds are still there. */
export function clearRounds(): boolean {
  try {
    store.change(drop(roundKeys()))
    return true
  } catch {
    return false
  }
}

export function keepsHistory(): boolean {
  try {
    return store.history()
  } catch {
    return false
  }
}

/** False when the choice was not saved. */
export function keepHistory(on: boolean): boolean {
  try {
    store.keepHistory(on)
    return true
  } catch {
    return false
  }
}
