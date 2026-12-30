import type { Catalog } from '../sdk/index'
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
  stats: { label: string; value: number }[]
}

const key = 'gamelobby.rounds'
const limit = 50

export function roundOf(catalog: Catalog, { match, winner, scores, stats, practice }: Result, selfId: string, at: number): Round | null {
  const self = match.players.find(player => player.id === selfId)
  const game = findGame(catalog, match.gameId)
  const map = findMap(catalog, match)
  if (!self || !game || !map) return null
  const own = stats?.[selfId]
  return {
    at, game: game.name, map: map.name, score: scores[selfId] ?? 0,
    outcome: practice ? 'practice' : winner === null ? 'draw' : winner === selfId || winner === self.team ? 'won' : 'lost',
    stats: own ? (game.stats ?? []).map(({ id, label }) => ({ label, value: own[id] ?? 0 })) : []
  }
}

// Storage can be blocked, edited or written by another version. Keep what still reads as a round.
export function loadRounds(): Round[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(stored) ? stored.filter(readable).slice(0, limit) : []
  } catch {
    return []
  }
}

function readable(round: Round | null): round is Round {
  return !!round && Number.isFinite(round.at) && Math.abs(round.at) < 8.64e15 && Number.isFinite(round.score) &&
    typeof round.game === 'string' && typeof round.map === 'string' && outcomes.includes(round.outcome) &&
    Array.isArray(round.stats) && round.stats.every(stat => typeof stat?.label === 'string' && Number.isFinite(stat.value))
}

/** Newest first. Reads again before writing, because another window may have added one. */
export function addRound(round: Round): Round[] {
  return save([round, ...loadRounds()].slice(0, limit))
}

export const clearRounds = () => save([])

function save(rounds: Round[]): Round[] {
  try {
    if (rounds.length) localStorage.setItem(key, JSON.stringify(rounds))
    else localStorage.removeItem(key)
  } catch {}
  return rounds
}
