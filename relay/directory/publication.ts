import { isProxy } from 'node:util/types'
import type { Catalog } from '../../sdk/catalog'
import { validDetails, type ServerDetails } from '../../shared/directory'
import { record } from '../../shared/protocol'
import { envelopeLimit, revisionId } from '../wire'

export const refreshWindowMs = 30_000
export const linkLimits = {
  maxPayload: envelopeLimit, maxFragments: 32, maxBufferedChunks: 64, perMessageDeflate: false, closeTimeout: 2000
}

// In-process publications bypass JSON.parse. Copy only plain data before checking its values.
function fields(value: unknown, limit: number) {
  if (isProxy(value) || !record(value)) return
  const keys = Reflect.ownKeys(value)
  if (keys.length > limit) return
  const copy: Record<string, unknown> = Object.create(null)
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !field?.enumerable || !Object.hasOwn(field, 'value')) return
    copy[key] = field.value
  }
  return copy
}

export function readPublication(catalog: Catalog, value: unknown): ServerDetails | 400 | 409 {
  const body = fields(value, 3)
  if (!body || Object.keys(body).length !== 3 || body.public !== true || !revisionId(body.revision)) return 400
  if (body.revision !== catalog.revision) return 409
  const server = fields(body.server, 10)
  return validDetails(catalog, server) ? server : 400
}
