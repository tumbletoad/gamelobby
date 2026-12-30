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

export const roundsKey = 'gamelobby.rounds'
const limit = 50
// As the game manifest allows them.
const labelLimit = 80
const statLimit = 32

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
    const stored: unknown = JSON.parse(localStorage.getItem(roundsKey) ?? '[]')
    return Array.isArray(stored) ? stored.flatMap(readRound).slice(0, limit) : []
  } catch {
    return []
  }
}

const labelled = (text: unknown) => typeof text === 'string' && text.length <= labelLimit

/** Builds the round anew, so nothing else that sits in storage survives the next save. */
function readRound(round: Round | null): Round[] {
  if (!round || !Number.isFinite(round.at) || Math.abs(round.at) >= 8.64e15 || !Number.isFinite(round.score) ||
    !labelled(round.game) || !labelled(round.map) || !outcomes.includes(round.outcome) ||
    !Array.isArray(round.stats) || round.stats.length > statLimit ||
    !round.stats.every(stat => labelled(stat?.label) && Number.isFinite(stat.value))) return []
  const { at, game, map, outcome, score, stats } = round
  return [{ at, game, map, outcome, score, stats: stats.map(({ label, value }) => ({ label, value })) }]
}

/** Newest first. Reads again before writing, because another window may have added one. False when it was not kept. */
export function addRound(round: Round): boolean {
  try {
    localStorage.setItem(roundsKey, JSON.stringify([round, ...loadRounds()].slice(0, limit)))
    return true
  } catch {
    return false
  }
}

/** False when the rounds are still there. */
export function clearRounds(): boolean {
  try {
    localStorage.removeItem(roundsKey)
    return true
  } catch {
    return false
  }
}
