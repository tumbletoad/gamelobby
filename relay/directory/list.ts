import { revisionId } from '../wire'
import { protocolVersion, type Catalog } from '../../sdk/catalog'
import {
  matchesFilter, serverLimit, validListing, type ServerFilter, type ServerListing
} from '../../shared/directory'
import { record } from '../../shared/protocol'

export const listBytes = 32 * 1024

export type ServerList =
  | { ok: true; servers: ServerListing[] }
  | { ok: false; reason: 'unreachable' | 'incompatible' | 'invalid' | 'busy' | 'cancelled' }

const invalid = { ok: false, reason: 'invalid' } as const

export function validDirectoryOrigin(origin: string) {
  const url = typeof origin === 'string' && URL.parse(origin)
  return !!url && url.origin === origin && url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' && Number(url.port) > 0
}

export function compatibleCatalog(catalog: Catalog) {
  return catalog.protocolVersion === protocolVersion && revisionId(catalog.revision)
}

/** The local lobby and its browser both check the complete reply before exposing any row. */
export function decodeList(bytes: Uint8Array, catalog: Catalog, filter: ServerFilter): ServerList {
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return invalid
  }
  if (!record(body) || Object.keys(body).length !== 2 || !revisionId(body.revision) ||
      !Array.isArray(body.servers) || body.servers.length > serverLimit) return invalid
  if (body.revision !== catalog.revision) return { ok: false, reason: 'incompatible' }
  const ids = new Set<string>()
  for (const row of body.servers) {
    if (!validListing(catalog, row) || !matchesFilter(row, filter) || ids.has(row.id)) return invalid
    ids.add(row.id)
  }
  return { ok: true, servers: body.servers }
}
