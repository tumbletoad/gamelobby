import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { protocolVersion, type Catalog } from '../../sdk/catalog'
import { listingId, matchesFilter, serverLimit, serverName, validDetails, type ServerListing } from '../../shared/directory'
import { record } from '../../shared/protocol'
import { budget } from '../operator-limits'
import { envelopeLimit, handshakeMs, revisionId, secret } from '../wire'

export const refreshWindowMs = 30_000

interface Options {
  catalog: Catalog
  /** Return the same signal for one approved host. Abort it to revoke that approval. */
  approve(bearer: string): AbortSignal | undefined
  now?: () => number
}

function reply(res: ServerResponse, status: number, value?: unknown) {
  const body = value === undefined ? '' : JSON.stringify(value)
  res.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body), Connection: 'close'
  }).end(body)
}

/** One local operator, one trusted release. No party service or game code runs here. */
export async function listenDirectory({ catalog, approve, now = () => performance.now() }: Options) {
  if (catalog.protocolVersion !== protocolVersion || !revisionId(catalog.revision)) throw new Error('Invalid release')
  const leases = new Map<AbortSignal, { server: ServerListing; expires: number }>()
  const requests = budget(20, 100)
  let host: string
  let closing: Promise<void> | undefined

  function prune(time: number) {
    for (const [scope, lease] of leases) {
      if (scope.aborted || lease.expires <= time) leases.delete(scope)
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { method, url = '', headers, headersDistinct } = req
    if (!requests()) return reply(res, 429)
    if (headersDistinct.host?.length !== 1 || headers.host !== host) return reply(res, 421)
    if (headers.origin !== undefined && headers.origin !== 'http://' + host) return reply(res, 403)
    if (headers['transfer-encoding'] || headers['content-encoding']) return reply(res, 415)
    const size = Number(headers['content-length'] ?? 0)
    if (size > envelopeLimit) return reply(res, 413)
    if (method === 'GET') {
      const filter = /^\/servers\?gameId=([a-z][a-z0-9-]{0,47})(?:&modeId=([a-z][a-z0-9-]{0,47}))?$/.exec(url)
      if (!filter || size || headers.authorization !== undefined) return reply(res, 400)
      const [, gameId, modeId] = filter
      prune(now())
      const servers = []
      for (const { server } of leases.values()) {
        if (matchesFilter(server, { gameId, modeId })) servers.push(server)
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
      prune(now())
      if (leases.get(scope)?.server.id !== id) return reply(res, 404)
      leases.delete(scope)
      return reply(res, 204)
    }

    if (!size || headers['content-type'] !== 'application/json') return reply(res, 415)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    if (closing || res.destroyed) return
    if (scope.aborted) return reply(res, 403)
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return reply(res, 400)
    }
    if (!record(body) || Object.keys(body).length !== 3 || body.public !== true ||
        !revisionId(body.revision)) return reply(res, 400)
    if (body.revision !== catalog.revision) return reply(res, 409)
    if (!validDetails(catalog, body.server)) return reply(res, 400)

    // Nothing awaits between checking ownership and replacing the complete snapshot.
    const time = now()
    prune(time)
    const current = leases.get(scope)
    if (create) {
      if (current) return reply(res, 409)
      if (leases.size >= serverLimit) return reply(res, 429)
    } else if (current?.server.id !== id) return reply(res, 404)
    const publicId = current?.server.id ?? randomBytes(16).toString('hex')
    const server = { ...body.server, id: publicId, name: serverName(publicId) }
    leases.set(scope, { server, expires: time + refreshWindowMs })
    reply(res, current ? 200 : 201, server)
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
    close() {
      return closing ??= new Promise<void>(resolve => {
        http.close(() => resolve())
        http.closeAllConnections()
        leases.clear()
      })
    }
  }
}
