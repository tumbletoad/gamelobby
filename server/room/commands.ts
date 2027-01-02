import { controlLimit, record, tokenPattern, validDownload, validPercent, validTeamPolicy, type Control, type Value } from '../../shared/protocol'
import type { Catalog } from '../../sdk/catalog'
import { visitCommand } from '../../shared/proposal'

function scalar(value: unknown): value is Value {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
}

/** Rebuild each command from its allowed fields. Identity and outcomes never come from the client. */
export function parseCommand(text: string, catalog?: Catalog): Control | null {
  if (Buffer.byteLength(text) > controlLimit) return null
  let value: unknown
  try { value = JSON.parse(text) } catch { return null }
  if (!record(value)) return null
  const { type, name, code, gameId, mapId, settings, scope, id, playerId, team, matchId, token } = value
  const { modeId, policy, expected } = value
  if (expected !== undefined && typeof expected !== 'string') return null
  switch (type) {
    case 'propose':
    case 'answer':
    case 'cancel-proposal':
    case 'confirm':
    case 'back': return catalog ? visitCommand(catalog, value) : null
    case 'create':
    case 'join': {
      if (typeof name !== 'string' || settings !== undefined && !record(settings)) return null
      if (value.spectator !== undefined && (type !== 'join' || value.spectator !== true)) return null
      // Saved choices from a previous build may be missing, obsolete, or wrongly typed.
      const saved = settings && Object.fromEntries(Object.entries(settings).filter(
        (pair): pair is [string, Value] => scalar(pair[1])))
      if (type === 'join') {
        return typeof code === 'string' ? { type, name, code: code.trim().toUpperCase(), settings: saved,
          ...(value.spectator && { spectator: true }) } : null
      }
      if (gameId !== undefined && typeof gameId !== 'string' ||
          mapId !== undefined && typeof mapId !== 'string') return null
      return { type, name, gameId, mapId, settings: saved }
    }
    case 'session-ack': return { type }
    case 'resume':
      return typeof token === 'string' && tokenPattern.test(token) ? { type, token } : null
    case 'select':
      return typeof gameId === 'string' && typeof mapId === 'string' ? { type, gameId, mapId, expected } : null
    case 'queue-add': {
      const { position } = value
      return typeof gameId === 'string' && typeof mapId === 'string' && (position === 'front' || position === 'end')
        ? { type, gameId, mapId, position } : null
    }
    case 'queue-remove': return typeof id === 'string' ? { type, id } : null
    case 'queue-move': {
      const { beforeId } = value
      return typeof id === 'string' && (beforeId === null || typeof beforeId === 'string')
        ? { type, id, beforeId } : null
    }
    case 'auto-next': return typeof value.enabled === 'boolean' ? { type, enabled: value.enabled } : null
    case 'ready-up': return typeof value.ready === 'boolean' ? { type, ready: value.ready, expected } : null
    case 'download': {
      const { status } = value
      return typeof gameId === 'string' && typeof mapId === 'string' && validDownload(status)
        ? { type, gameId, mapId, status } : null
    }
    case 'mode': return modeId === null || typeof modeId === 'string' ? { type, modeId } : null
    case 'teams': return validTeamPolicy(policy) ? { type, policy } : null
    case 'setting':
      return (scope === 'game' || scope === 'map' || scope === 'player') && typeof id === 'string' &&
        scalar(value.value) ? { type, scope, id, value: value.value, expected } : null
    case 'rename': return typeof name === 'string' ? { type, name } : null
    case 'remove': return typeof playerId === 'string' ? { type, playerId } : null
    case 'team': return typeof team === 'string' && (playerId === undefined || typeof playerId === 'string') ? { type, team, playerId, expected } : null
    case 'spectate':
      return typeof value.spectating === 'boolean' && playerId === undefined
        ? { type, spectating: value.spectating, expected } : null
    case 'watching':
      return typeof matchId === 'string' && typeof value.active === 'boolean' && playerId === undefined
        ? { type, matchId, active: value.active } : null
    case 'seat':
      if (typeof value.seated !== 'boolean' || playerId !== undefined && typeof playerId !== 'string' ||
          value.wait !== undefined && (value.wait !== true || !value.seated || playerId !== undefined || team !== undefined) ||
          team !== undefined && (!value.seated || typeof team !== 'string')) return null
      return { type, seated: value.seated, wait: value.wait, playerId, team, expected }
    case 'launch': return { type, expected }
    case 'leave': return { type }
    case 'return': return value.roundId === undefined || typeof value.roundId === 'string' ? { type, roundId: value.roundId } : null
    case 'progress':
    case 'preparing': {
      const { percent, received } = value
      if (typeof matchId !== 'string' || !validPercent(percent)) return null
      if (received === undefined) return { type, matchId, percent }
      if (type !== 'progress' || percent === 100 || typeof received !== 'number' ||
          !Number.isSafeInteger(received) || received <= 0) return null
      return { type, matchId, percent, received }
    }
    case 'ready':
    case 'failed':
      return typeof matchId === 'string' ? { type, matchId } : null
    default:
      return null
  }
}
