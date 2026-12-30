import type { Command, Scores } from '../../shared/protocol'

export const payloadLimit = 16 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function scores(value: unknown): value is Scores {
  if (!record(value)) return false
  const entries = Object.values(value)
  return entries.length > 0 && entries.length <= 8 && entries.every(Number.isFinite)
}

// Bound nesting before serializing untrusted data or cloning it into a game frame.
function safePayload(value: unknown, depth = 0): boolean {
  if (depth > 64) return false
  if (typeof value === 'number') return Number.isFinite(value)
  if (!value || typeof value !== 'object') return value !== undefined
  return Object.values(value).every(item => safePayload(item, depth + 1))
}

export function parseCommand(text: string): Command | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!record(value)) return null
  const { type, name, code, mode, team, matchId, payload } = value
  switch (type) {
    case 'create':
      return typeof name === 'string' ? { type, name } : null
    case 'join':
      return typeof name === 'string' && typeof code === 'string' ? { type, name, code } : null
    case 'mode':
      return mode === 'ffa' || mode === 'teams' ? { type, mode } : null
    case 'team':
      return team === 'red' || team === 'blue' ? { type, team } : null
    case 'launch':
    case 'return':
      return { type }
    case 'ready':
      return typeof matchId === 'string' ? { type, matchId } : null
    case 'update':
    case 'finish':
      return typeof matchId === 'string' && scores(value.scores)
        ? { type, matchId, scores: value.scores } : null
    case 'data':
      if (typeof matchId !== 'string' || !safePayload(payload)) return null
      return Buffer.byteLength(JSON.stringify(payload)) < payloadLimit ? { type, matchId, payload } : null
    default:
      return null
  }
}
