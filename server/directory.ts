import { Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { budget } from '../relay/operator-limits'
import type { Catalog } from '../sdk/catalog'
import { validFilter } from '../shared/directory'
import { listServers, validDirectoryOrigin } from '../web/network/directory'

export interface Community {
  origin: string
  catalog: Catalog
}

// A connection to a wildcard listener can also have a loopback localAddress.
function localLobby({ headers, headersDistinct, socket }: IncomingMessage) {
  const bound = 'server' in socket && socket.server instanceof Server && socket.server.address()
  return !!bound && typeof bound === 'object' && bound.address === '127.0.0.1' &&
    socket.localAddress === bound.address && socket.remoteAddress === bound.address &&
    headersDistinct.host?.length === 1 && headers.host === '127.0.0.1:' + bound.port
}

function reply(res: ServerResponse, status: number, body = '') {
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body), Connection: 'close'
  }).end(body)
}

export function createDirectoryReader({ origin, catalog }: Community) {
  if (!validDirectoryOrigin(origin)) throw new Error('Invalid directory origin')
  const allow = budget(8, 32)
  let active = 0

  async function read(req: IncomingMessage, res: ServerResponse) {
    const { headers, url = '' } = req
    const lobby = 'http://' + headers.host
    if (!localLobby(req) || lobby === origin) return reply(res, 421)
    if ((headers.origin !== undefined && headers.origin !== lobby) ||
        (headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin' ||
        (headers.referer !== undefined && (req.headersDistinct.referer?.length !== 1 ||
          URL.parse(headers.referer)?.origin !== lobby)) ||
        headers.authorization !== undefined || headers['proxy-authorization'] !== undefined) return reply(res, 403)
    const match = /^\/servers\?gameId=([^&]+)(?:&modeId=([^&]+))?$/.exec(url)
    if (req.method !== 'GET' || !match || (headers['content-length'] ?? '0') !== '0' ||
        headers['transfer-encoding'] !== undefined || headers['content-encoding'] !== undefined) return reply(res, 400)
    const filter = { gameId: match[1], modeId: match[2] }
    if (!validFilter(catalog, filter)) return reply(res, 400)
    if (active >= 4 || !allow()) return reply(res, 429)
    active++
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      // Build a fresh request. Browser cookies can span every port on this host.
      const result = await listServers(origin, catalog, filter, controller.signal, 'directory')
      if (res.destroyed) return
      if (result.ok) return reply(res, 200, JSON.stringify({ revision: catalog.revision, servers: result.servers }))
      if (result.reason === 'busy') return reply(res, 429)
      if (result.reason === 'incompatible') return reply(res, 409)
      reply(res, 502)
    } finally {
      active--
    }
  }

  return read
}
