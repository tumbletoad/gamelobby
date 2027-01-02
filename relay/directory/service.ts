import { randomBytes } from 'node:crypto'
import { addAbortListener, once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { isProxy } from 'node:util/types'
import { protocolVersion, type Catalog } from '../../sdk/catalog'
import {
  listingId, matchesFilter, serverLimit, serverName, validDetails, type Publication, type ServerDetails, type ServerListing
} from '../../shared/directory'
import { record } from '../../shared/protocol'
import { budget } from '../operator-limits'
import { envelopeLimit, handshakeMs, revisionId, secret } from '../wire'

export const refreshWindowMs = 30_000

interface Options {
  catalog: Catalog
  /** Return the same signal for one approved host. Abort it to revoke that approval. */
  approve(bearer: string): AbortSignal | undefined
  /** One local browser app may read public listings without credentials. */
  readOrigin?: string
  now?: () => number
}

export interface DirectoryLease {
  readonly id: string
  readonly signal: AbortSignal
  current(): ServerListing | undefined
  renew(publication: Publication): boolean
  close(): void
}

type OperatorState = 'reserved' | 'published'

interface Registration {
  server: ServerListing
  expires: number
  operator?: OperatorState
  close(): void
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

function readPublication(catalog: Catalog, value: unknown): ServerDetails | 400 | 409 {
  const body = fields(value, 3)
  if (!body || Object.keys(body).length !== 3 || body.public !== true || !revisionId(body.revision)) return 400
  if (body.revision !== catalog.revision) return 409
  const server = fields(body.server, 9)
  return validDetails(catalog, server) ? server : 400
}

function reply(res: ServerResponse, status: number, value?: unknown) {
  const body = value === undefined ? '' : JSON.stringify(value)
  res.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body), Connection: 'close'
  }).end(body)
}

/** One local operator, one trusted release. No party service or game code runs here. */
export async function listenDirectory({ catalog, approve, readOrigin, now = () => performance.now() }: Options) {
  if (catalog.protocolVersion !== protocolVersion || !revisionId(catalog.revision)) throw new Error('Invalid release')
  if (readOrigin !== undefined) {
    const url = typeof readOrigin === 'string' && URL.parse(readOrigin)
    if (!url || url.origin !== readOrigin || url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' || Number(url.port) <= 0) throw new Error('Invalid directory read origin')
  }
  const leases = new Map<AbortSignal, Registration>()
  const requests = budget(20, 100)
  let host: string
  let closing: Promise<void> | undefined

  function prune() {
    const time = now()
    for (const [scope, lease] of leases) {
      if (scope.aborted || lease.expires <= time) lease.close()
    }
  }

  function register(owner: AbortSignal, details: ServerDetails,
    operator?: { state: OperatorState; controller: AbortController }) {
    const id = randomBytes(16).toString('hex')
    const lease: Registration = {
      server: { ...details, id, name: serverName(id) },
      expires: now() + refreshWindowMs,
      operator: operator?.state,
      close() {
        if (leases.get(owner) !== lease) return
        // An abort listener may immediately publish a replacement for this owner.
        leases.delete(owner)
        clearTimeout(timer)
        listener[Symbol.dispose]()
        operator?.controller.abort()
      }
    }
    function expire() {
      if (leases.get(owner) !== lease) return
      const left = lease.expires - now()
      if (left <= 0) lease.close()
      else timer = setTimeout(expire, Math.ceil(left))
    }
    const listener = addAbortListener(owner, lease.close)
    let timer = setTimeout(expire, refreshWindowMs)
    leases.set(owner, lease)
    return lease
  }

  function replace(lease: Registration, details: ServerDetails) {
    const { id, name } = lease.server
    lease.server = { ...details, id, name }
    lease.expires = now() + refreshWindowMs
  }

  function operatorLease(owner: AbortSignal, publication: Publication, state: OperatorState): DirectoryLease | undefined {
    if (closing || !(owner instanceof AbortSignal)) return
    prune()
    if (closing || owner.aborted || leases.has(owner) || leases.size >= serverLimit || !requests()) return
    const details = readPublication(catalog, publication)
    if (typeof details === 'number') return
    const controller = new AbortController()
    const lease = register(owner, details, { state, controller })
    function active() {
      if (closing || leases.get(owner) !== lease) return false
      prune()
      return !closing && leases.get(owner) === lease
    }
    return {
      id: lease.server.id,
      signal: controller.signal,
      current: () => active() && lease.operator === 'published' ? { ...lease.server } : undefined,
      renew(next) {
        if (!active() || !requests()) return false
        const details = readPublication(catalog, next)
        if (typeof details === 'number') return false
        replace(lease, details)
        lease.operator = 'published'
        return true
      },
      close: lease.close
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { method, url = '', headers, headersDistinct } = req
    if (readOrigin && method === 'GET') res.setHeader('Vary', 'Origin')
    if (!requests()) return reply(res, 429)
    if (headersDistinct.host?.length !== 1 || headers.host !== host) return reply(res, 421)
    const crossOrigin = headers.origin !== undefined && headers.origin !== 'http://' + host
    if (crossOrigin && (method !== 'GET' || headers.origin !== readOrigin || headersDistinct.origin?.length !== 1 ||
        headers.cookie !== undefined || (headers['sec-fetch-site'] ?? 'same-site') !== 'same-site')) return reply(res, 403)
    if (headers['transfer-encoding'] || headers['content-encoding']) return reply(res, 415)
    const size = Number(headers['content-length'] ?? 0)
    if (size > envelopeLimit) return reply(res, 413)
    if (method === 'GET') {
      const filter = /^\/servers\?gameId=([a-z][a-z0-9-]{0,47})(?:&modeId=([a-z][a-z0-9-]{0,47}))?$/.exec(url)
      if (!filter || size || headers.authorization !== undefined) return reply(res, 400)
      if (crossOrigin && readOrigin) res.setHeader('Access-Control-Allow-Origin', readOrigin)
      const [, gameId, modeId] = filter
      prune()
      const servers = []
      for (const { server, operator } of leases.values()) {
        if (operator !== 'reserved' && matchesFilter(server, { gameId, modeId })) servers.push(server)
      }
      return reply(res, 200, { revision: catalog.revision, servers })
    }

    const id = url.startsWith('/servers/') ? url.slice('/servers/'.length) : ''
    const create = method === 'POST' && url === '/servers'
    const change = (method === 'PUT' || method === 'DELETE') && listingId.test(id)
    if (!create && !change) return reply(res, 404)
    const bearer = headers.authorization?.startsWith('Bearer ') ? headers.authorization.slice(7) : undefined
    if (headersDistinct.authorization?.length !== 1 || !secret(bearer)) return reply(res, 403)
    const scope = approve(bearer)
    if (!scope || scope.aborted) return reply(res, 403)
    if (method === 'DELETE') {
      if (size) return reply(res, 400)
      prune()
      const current = leases.get(scope)
      if (!current || current.operator || current.server.id !== id) return reply(res, 404)
      current.close()
      return reply(res, 204)
    }

    if (!size || headers['content-type'] !== 'application/json') return reply(res, 415)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    // Expiry callbacks can revoke approvals, replace a listing or shut down the directory.
    prune()
    if (closing || res.destroyed) return
    if (scope.aborted) return reply(res, 403)
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return reply(res, 400)
    }
    const details = readPublication(catalog, body)
    if (typeof details === 'number') return reply(res, details)
    const current = leases.get(scope)
    if (create) {
      if (current) return reply(res, 409)
      if (leases.size >= serverLimit) return reply(res, 429)
      return reply(res, 201, register(scope, details).server)
    }
    if (!current || current.operator || current.server.id !== id) return reply(res, 404)
    replace(current, details)
    reply(res, 200, current.server)
  }

  const http = createServer({
    maxHeaderSize: 4096, headersTimeout: handshakeMs, requestTimeout: handshakeMs, connectionsCheckingInterval: 1000
  }, (req, res) => void handle(req, res).catch(() => res.destroy()))
  http.maxConnections = 32
  http.timeout = handshakeMs
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Missing local address')
  host = '127.0.0.1:' + address.port
  return {
    origin: 'http://' + host,
    open: (owner: AbortSignal, publication: Publication) => operatorLease(owner, publication, 'published'),
    reserve: (owner: AbortSignal, publication: Publication) => operatorLease(owner, publication, 'reserved'),
    close() {
      if (closing) return closing
      closing = new Promise<void>(resolve => http.close(() => resolve()))
      http.closeAllConnections()
      for (const lease of leases.values()) lease.close()
      return closing
    }
  }
}
