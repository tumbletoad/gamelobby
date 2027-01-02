import { get, Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { compatibleCatalog, decodeList, listBytes, validDirectoryOrigin, type ServerList } from '../relay/directory/list'
import { budget } from '../relay/operator-limits'
import { handshakeMs } from '../relay/wire'
import type { Catalog } from '../sdk/catalog'
import { validFilter, type ServerFilter } from '../shared/directory'

export interface Community {
  origin: string
  catalog: Catalog
}

// A connection to a wildcard listener can also have a loopback localAddress.
export function localLobby({ headers, headersDistinct, socket }: IncomingMessage) {
  const bound = 'server' in socket && socket.server instanceof Server && socket.server.address()
  return !!bound && typeof bound === 'object' && bound.address === '127.0.0.1' &&
    socket.localAddress === bound.address && socket.remoteAddress === bound.address &&
    headersDistinct.host?.length === 1 && headers.host === '127.0.0.1:' + bound.port
}

export function localRead(req: IncomingMessage) {
  const { headers, headersDistinct } = req
  const lobby = 'http://' + headers.host
  return (headers.origin === undefined || headersDistinct.origin?.length === 1 && headers.origin === lobby) &&
    (headers['sec-fetch-site'] ?? 'same-origin') === 'same-origin' &&
    (headers.referer === undefined || headersDistinct.referer?.length === 1 && URL.parse(headers.referer)?.origin === lobby) &&
    headers.authorization === undefined && headers['proxy-authorization'] === undefined
}

function reply(res: ServerResponse, status: number, body = '') {
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body), Connection: 'close'
  }).end(body)
}

// The loopback service must be contacted directly, even when Node uses a system proxy.
async function lookup(origin: string, catalog: Catalog, filter: ServerFilter, signal: AbortSignal): Promise<ServerList> {
  if (!compatibleCatalog(catalog)) return { ok: false, reason: 'incompatible' }
  const { gameId, modeId } = filter
  const url = origin + '/servers?gameId=' + gameId + (modeId ? '&modeId=' + modeId : '')
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = get(url, { agent: false, signal }).on('error', reject)
      // An unsolicited protocol switch can close the request without a response or an error.
      const closed = () => reject(new Error('Directory closed before sending a response'))
      request.once('close', closed)
      request.once('response', message => {
        request.off('close', closed)
        resolve(message)
      })
    })
    if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json' ||
        response.headersDistinct['content-type']?.length !== 1 || response.headers['content-encoding'] !== undefined) {
      response.destroy()
      return { ok: false, reason: response.statusCode === 429 ? 'busy' : 'invalid' }
    }
    const bytes = new Uint8Array(listBytes)
    let length = 0
    for await (const chunk of response) {
      if (length + chunk.length > bytes.length) return { ok: false, reason: 'invalid' }
      bytes.set(chunk, length)
      length += chunk.length
    }
    return decodeList(bytes.subarray(0, length), catalog, filter)
  } catch {
    return { ok: false, reason: 'unreachable' }
  }
}

export function createDirectoryReader({ origin, catalog }: Community) {
  if (!validDirectoryOrigin(origin)) throw new Error('Invalid directory origin')
  const allow = budget(8, 32)
  let active = 0

  return async function read(req: IncomingMessage, res: ServerResponse) {
    const { headers, url = '' } = req
    const lobby = 'http://' + headers.host
    if (!localLobby(req) || lobby === origin) return reply(res, 421)
    if (!localRead(req)) return reply(res, 403)
    const match = /^\/servers\?gameId=([^&]+)(?:&modeId=([^&]+))?$/.exec(url)
    if (req.method !== 'GET' || !match || (headers['content-length'] ?? '0') !== '0' ||
        headers['transfer-encoding'] !== undefined || headers['content-encoding'] !== undefined) return reply(res, 400)
    const filter = { gameId: match[1], modeId: match[2] }
    if (!validFilter(catalog, filter)) return reply(res, 400)
    if (active >= 4 || !allow()) return reply(res, 429)
    active++
    const controller = new AbortController()
    const stop = () => controller.abort()
    res.once('close', stop)
    req.socket.once('close', stop)
    try {
      // Build a fresh request. Browser cookies can span every port on this host.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(handshakeMs)])
      const result = await lookup(origin, catalog, filter, signal)
      if (controller.signal.aborted || res.destroyed) return
      if (result.ok) return reply(res, 200, JSON.stringify({ revision: catalog.revision, servers: result.servers }))
      if (result.reason === 'busy') return reply(res, 429)
      if (result.reason === 'incompatible') return reply(res, 409)
      reply(res, 502)
    } finally {
      req.socket.off('close', stop)
      res.off('close', stop)
      active--
    }
  }
}
