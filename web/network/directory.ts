import { handshakeMs, revisionId } from '../../relay/wire'
import { protocolVersion, type Catalog } from '../../sdk/catalog'
import {
  matchesFilter, serverLimit, validFilter, validListing, type ServerFilter, type ServerListing
} from '../../shared/directory'
import { record } from '../../shared/protocol'

export type ServerList =
  | { ok: true; servers: ServerListing[] }
  | { ok: false; reason: 'unreachable' | 'incompatible' | 'invalid' | 'busy' | 'cancelled' }

const invalid = { ok: false, reason: 'invalid' } as const

export function validDirectoryOrigin(origin: string) {
  const url = typeof origin === 'string' && URL.parse(origin)
  return !!url && url.origin === origin && url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' && Number(url.port) > 0
}

async function readList(response: Response, catalog: Catalog, filter: ServerFilter,
  source: 'lobby' | 'directory'): Promise<ServerList> {
  if (response.status !== 200 || response.headers.get('content-type') !== 'application/json' || !response.body) {
    void response.body?.cancel().catch(() => {})
    if (response.status === 429) return { ok: false, reason: 'busy' }
    if (source === 'lobby' && response.status === 409) return { ok: false, reason: 'incompatible' }
    return response.status >= 500 ? { ok: false, reason: 'unreachable' } : invalid
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(32 * 1024)
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.length > bytes.length) {
      void reader.cancel().catch(() => {})
      return invalid
    }
    bytes.set(value, length)
    length += value.length
  }
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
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

/** Read a snapshot from the local service. An empty successful query is distinct from a failed refresh. */
export async function listServers(origin: string, catalog: Catalog, filter: ServerFilter,
  signal?: AbortSignal, source: 'lobby' | 'directory' = 'lobby'): Promise<ServerList> {
  if (!validDirectoryOrigin(origin) || !validFilter(catalog, filter)) return invalid
  if (catalog.protocolVersion !== protocolVersion || !revisionId(catalog.revision)) {
    return { ok: false, reason: 'incompatible' }
  }
  const { gameId, modeId } = filter
  const query = 'gameId=' + gameId + (modeId ? '&modeId=' + modeId : '')
  try {
    const timeout = AbortSignal.timeout(handshakeMs)
    const response = await fetch(origin + '/servers?' + query, {
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    return await readList(response, catalog, { gameId, modeId }, source)
  } catch {
    return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unreachable' }
  }
}
