import { compatibleCatalog, decodeList, listBytes, validDirectoryOrigin, type ServerList } from '../../relay/directory/list'
import { handshakeMs } from '../../relay/wire'
import type { Catalog } from '../../sdk/catalog'
import { validFilter, type ServerFilter } from '../../shared/directory'

export type { ServerList } from '../../relay/directory/list'

const invalid = { ok: false, reason: 'invalid' } as const

async function readList(response: Response, catalog: Catalog, filter: ServerFilter): Promise<ServerList> {
  if (response.status !== 200 || response.headers.get('content-type') !== 'application/json' || !response.body) {
    void response.body?.cancel().catch(() => {})
    if (response.status === 429) return { ok: false, reason: 'busy' }
    if (response.status === 409) return { ok: false, reason: 'incompatible' }
    return response.status >= 500 ? { ok: false, reason: 'unreachable' } : invalid
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(listBytes)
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
  return decodeList(bytes.subarray(0, length), catalog, filter)
}

/** Read a snapshot from the local service. An empty successful query is distinct from a failed refresh. */
export async function listServers(origin: string, catalog: Catalog, filter: ServerFilter,
  signal?: AbortSignal): Promise<ServerList> {
  if (!validDirectoryOrigin(origin) || !validFilter(catalog, filter)) return invalid
  if (!compatibleCatalog(catalog)) {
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
    return await readList(response, catalog, { gameId, modeId })
  } catch {
    return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unreachable' }
  }
}
