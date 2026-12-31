import { statColumns, statLimit, type Catalog, type Stat } from '../sdk/catalog'
import type { Result } from '../shared/protocol'
import { findGame, findMap } from './rules'

const outcomes = ['won', 'lost', 'draw', 'practice'] as const

/** One finished round as its player remembers it. It names no party, no friend and no host. */
export interface Round {
  at: number
  game: string
  map: string
  outcome: (typeof outcomes)[number]
  score: number
  stats: Kept[]
}

type Kept = { label: string; value: number; format?: Stat['format'] }
/** A plain number has no format at all, so rounds from before there were any still read as they were written. */
const kept = ({ label, value, format }: Kept): Kept => format === 'percent' ? { label, value, format } : { label, value }

// Every round is an entry of its own, and so is the choice to keep none. Windows of one browser
// never write back what they read, so a round, a deletion and a choice cannot undo each other.
const prefix = 'gamelobby.round.'
const offKey = 'gamelobby.history-off'
const limit = 50
// As the game manifest allows them, in whole characters. Some take two places in a string.
const labelLimit = 80

export function roundOf(catalog: Catalog, { match, winner, scores, stats, practice }: Result, selfId: string, at: number): Round | null {
  const self = match.players.find(player => player.id === selfId)
  const game = findGame(catalog, match.gameId)
  const map = findMap(catalog, match)
  if (!self || !game || !map) return null
  const own = stats?.[selfId]
  return {
    at, game: game.name, map: map.name, score: scores[selfId] ?? 0,
    outcome: practice ? 'practice' : winner === null ? 'draw' : winner === selfId || winner === self.team ? 'won' : 'lost',
    stats: own ? statColumns(game, map).map(({ id, label, format }) => kept({ label, value: own[id] ?? 0, format })) : []
  }
}

const keys = () => Object.keys(localStorage).filter(key => key.startsWith(prefix))

/** Whether a storage event concerns the history. Without a key everything was cleared. */
export const isHistory = (key: string | null) => key === null || key === offKey || key.startsWith(prefix)

// Storage can be blocked, edited or written by another version. Keep only what this version would write itself.
function stored(names = keys()): { key: string; round: Round }[] {
  return names.flatMap(key => {
    const text = localStorage.getItem(key) ?? ''
    const round = readRound(text)
    return round && JSON.stringify(round) === text ? [{ key, round }] : []
  }).sort((a, b) => b.round.at - a.round.at).slice(0, limit)
}

/** Newest first. */
export function loadRounds(): Round[] {
  try {
    return stored().map(({ round }) => round)
  } catch {
    return []
  }
}

const labelled = (text: unknown) => typeof text === 'string' && text.length <= 2 * labelLimit && [...text].length <= labelLimit

function readRound(text: string): Round | null {
  try {
    const { at, game, map, outcome, score, stats }: Round = JSON.parse(text)
    if (!Number.isFinite(at) || Math.abs(at) >= 8.64e15 || !Number.isFinite(score) || !labelled(game) || !labelled(map) ||
      !outcomes.includes(outcome) || !Array.isArray(stats) || stats.length > statLimit ||
      !stats.every(stat => labelled(stat?.label) && Number.isFinite(stat.value))) return null
    return { at, game, map, outcome, score, stats: stats.map(kept) }
  } catch {
    return null
  }
}

/** False when it was not kept. */
export function addRound({ at, game, map, outcome, score, stats }: Round): boolean {
  try {
    localStorage.setItem(prefix + at + '.' + Math.random().toString(36).slice(2), JSON.stringify({ at, game, map, outcome, score, stats }))
    // Only what this look found may go. Another window can add a round meanwhile.
    const seen = keys()
    const kept = new Set(stored(seen).map(({ key }) => key))
    for (const key of seen) if (!kept.has(key)) localStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** False when some rounds are still there. */
export function clearRounds(): boolean {
  try {
    for (const key of keys()) localStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

export function keepsHistory(): boolean {
  try {
    return localStorage.getItem(offKey) === null
  } catch {
    return false
  }
}

/** False when the choice was not saved. */
export function keepHistory(on: boolean): boolean {
  try {
    if (on) localStorage.removeItem(offKey)
    else localStorage.setItem(offKey, '1')
    return true
  } catch {
    return false
  }
}
