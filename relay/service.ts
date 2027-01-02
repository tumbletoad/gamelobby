import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Catalog } from '../sdk/catalog'
import { serveSite, type Route } from '../server/assets'
import { preloadHeader } from '../shared/package'
import { partyLimit } from '../shared/protocol'
import { createOperator, same, type Slot } from './operator'
import { budget, trackSources, type Source } from './operator-limits'
import { envelopeLimit, handshakeMs, httpsOrigin, parseInvite, secret, type AdmissionReply } from './wire'

/** Its message is safe to print. It never contains a path, a key or the text of a file. */
export class SetupError extends Error {}

const publicPaths = ['/', '/app.js', '/app.css']
const statuses = { used: 409, expired: 410, version: 409, offline: 503, busy: 429 }
// A desktop link needs nothing else. Anything more could name another origin, protocol or credential.
const desktopHeaders = ['host', 'connection', 'upgrade', 'authorization', 'user-agent',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions']

function only({ headersDistinct }: IncomingMessage, name: string, value: string) {
  const sent = headersDistinct[name]
  return sent?.length === 1 && sent[0] === value
}

function bearer({ headersDistinct }: IncomingMessage) {
  const sent = headersDistinct.authorization
  return sent?.length === 1 ? /^Bearer ([\w-]{43})$/.exec(sent[0])?.[1] : undefined
}

function deny(res: ServerResponse, status: number) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Length': 0, Connection: 'close' }).end()
}

function refuse(socket: Duplex, status: number) {
  socket.once('finish', () => socket.destroy())
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

async function readRelease(root: URL) {
  try {
    const [catalog, routes]: [Catalog, Record<string, Route>] = await Promise.all(
      ['catalog.json', 'routes.json'].map(async name => JSON.parse(await readFile(new URL(name, root), 'utf8')))) as never
    const capacity = Math.min(32, partyLimit(catalog) - 1)
    if (/^[\w-]{64}$/.test(catalog.revision) && capacity > 0 &&
        [...publicPaths, '/catalog.json'].every(path => Object.hasOwn(routes, path))) return { catalog, routes, capacity }
  } catch {
    // The same answer as for a release that can be read but is incomplete.
  }
  throw new SetupError('The release beside this service is missing or incomplete.')
}

/** Serves one staged release and the invitations of one desktop. See wire.ts for the messages. */
export async function listenRelay(root: URL, { origin, bind, key, certificate, privateKey }: {
  origin: string; bind: string; key: string; certificate: Buffer; privateKey: Buffer
}): Promise<{ origin: string; close(): Promise<void> }> {
  if (!httpsOrigin(origin)) throw new SetupError('The origin must be an exact https:// origin.')
  if (!isIP(bind)) throw new SetupError('The bind address must be an IP address.')
  if (!secret(key)) throw new SetupError('The operator key must be 32 random bytes as base64url.')
  const { hostname, port } = new URL(origin)
  if (port === '0' && (hostname !== '127.0.0.1' || bind !== '127.0.0.1')) {
    throw new SetupError('Only a loopback test can leave the port open.')
  }
  const { catalog, routes, capacity } = await readRelease(root)
  const releaseBytes = Object.values(routes).reduce((sum, route) => sum + route.bytes, 0)
  const serve = await serveSite(root, [hostname])

  const sources = trackSources(capacity + 1)
  const publicBytes = budget(2 ** 22, 2 ** 27)
  const downloads = new Map<ServerResponse, { cookies: string; slot: Slot }>()
  const operator = createOperator({
    revision: catalog.revision, capacity, releaseBytes, routeCount: Object.keys(routes).length,
    revoked() {
      for (const [res, { cookies }] of downloads) if (!visitors(cookies).length) res.destroy()
    }
  })
  let host = ''
  let closing: Promise<void> | undefined

  function visitors(cookies = '') {
    const live: Slot[] = []
    for (const [, index, cookie] of cookies.matchAll(/(?<=^|; )__Host-guest-(\d{1,2})=([\w-]{43})(?=;|$)/g)) {
      const slot = operator.visitor(Number(index), cookie)
      if (slot) live.push(slot)
    }
    return live
  }

  function handle(req: IncomingMessage, res: ServerResponse) {
    const { method, url = '', headers } = req
    // The page asks this before it offers to create a party, which only a real host can do.
    if (url.split('?')[0] === '/catalog.json') res.setHeader('X-GameLobby-Relay', '1')
    const source = sources.of(req.socket)
    if (!source) return deny(res, 429)
    // Only a live guest reading an exact private route pays from a seat.
    // A cold party download must leave room for public pages and new joins.
    const reject = (status: number) => deny(res, source.requests() ? status : 429)
    if (!only(req, 'host', host)) return reject(421)
    if (url === '/admit') {
      if (!source.requests()) return deny(res, 429)
      return void admit(req, res, source).catch(() => res.destroy())
    }
    if (method !== 'GET' && method !== 'HEAD') return reject(405)
    if (headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0)) return reject(400)
    // Messaging apps can append tracking parameters before the invitation fragment.
    // Only the landing page accepts them. Charge the same bytes as a plain visit.
    const path = url.startsWith('/?') ? '/' : url
    const guests = publicPaths.includes(path) ? undefined : visitors(headers.cookie)
    if (guests?.length === 0) return reject(403)
    if (!Object.hasOwn(routes, path)) return reject(404)
    const cost = method === 'GET' ? routes[path].bytes : 0
    if (guests) {
      // Tabs share cookies. Charge one live seat that can cover the entire request.
      const active = new Map<Slot, number>()
      for (const { slot } of downloads.values()) active.set(slot, (active.get(slot) ?? 0) + 1)
      const preload = headers[preloadHeader] !== undefined
      const slot = guests.find(guest => (active.get(guest) ?? 0) < 12 && guest.assets(cost, preload))
      if (!slot) return deny(res, 429)
      downloads.set(res, { cookies: headers.cookie!, slot })
      res.once('close', () => downloads.delete(res))
    } else if (!source.requests() || !source.bytes(cost) || !publicBytes(cost)) return deny(res, 429)
    serve(req, res)
  }

  async function admit(req: IncomingMessage, res: ServerResponse, source: Source) {
    const { method, headers } = req
    if (method !== 'POST') return deny(res, 405)
    if (!only(req, 'origin', origin) || (headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin') return deny(res, 403)
    if (headers['content-type'] !== 'application/json' || headers['content-encoding'] !== undefined) return deny(res, 415)
    if (!source.attempts()) return reply({ ok: false, reason: 'busy' })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > envelopeLimit) return void res.destroy()
      chunks.push(chunk)
    }
    const request = parseInvite(Buffer.concat(chunks).toString())
    if (!request) return deny(res, 400)
    if (res.destroyed) return
    if (request.revision !== catalog.revision) return reply({ ok: false, reason: 'version' })
    const { reply: answer, pass } = operator.admit(request.invite)
    // The server decides how long it works, also after the desktop renews its sharing.
    if (pass) res.setHeader('Set-Cookie', `__Host-guest-${pass.index}=${pass.cookie}; Path=/; Secure; HttpOnly; SameSite=Strict`)
    reply(answer)

    function reply(message: AdmissionReply) {
      const body = JSON.stringify(message)
      res.writeHead(message.ok ? 200 : statuses[message.reason], {
        'Content-Type': 'application/json', 'Content-Length': body.length,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'
      }).end(body)
    }
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => socket.destroy())
    const { url = '', headers } = req
    if (closing) return refuse(socket, 503)
    if (!sources.of(req.socket)?.attempts()) return refuse(socket, 429)
    if (!only(req, 'host', host)) return refuse(socket, 421)
    // ws would accept the first subprotocol that a client offers.
    if (headers['sec-websocket-protocol'] !== undefined) return refuse(socket, 400)
    const guest = /^\/guest\?revision=([\w-]{64})$/.exec(url)
    if (guest) {
      if (!only(req, 'origin', origin) || headers.authorization !== undefined) return refuse(socket, 403)
      return operator.connect(req, socket, head, guest[1] === catalog.revision)
    }
    if (url !== '/publish' && url !== '/pipe') return refuse(socket, 404)
    if (!Object.keys(headers).every(name => desktopHeaders.includes(name))) return refuse(socket, 400)
    const credential = bearer(req)
    if (!credential) return refuse(socket, 401)
    if (url === '/pipe') {
      if (!operator.dial(req, socket, head, credential)) refuse(socket, 403)
    } else if (!same(credential, key)) refuse(socket, 403)
    else if (operator.occupied()) refuse(socket, 409)
    else operator.enroll(req, socket, head)
  }

  function close() {
    return closing ??= (async () => {
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      operator.stop()
      server.closeAllConnections()
      // Give the last close frames a moment. Then end every socket, whatever its state.
      const timer = setTimeout(sources.close, 500)
      await closed
      clearTimeout(timer)
      sources.close()
    })()
  }

  const server = createTLS()
  function createTLS() {
    try {
      return createServer({
        cert: certificate, key: privateKey, minVersion: 'TLSv1.2', handshakeTimeout: handshakeMs, maxHeaderSize: 8192,
        headersTimeout: handshakeMs, requestTimeout: handshakeMs, connectionsCheckingInterval: 2000
      }, handle)
    } catch {
      sources.close()
      throw new SetupError('The certificate and private key do not work together.')
    }
  }
  server.timeout = 30_000 // Also ends a download that stopped moving. WebSockets keep their own time.
  server.on('connection', (socket: Socket) => sources.accept(socket))
  server.on('upgrade', upgrade)
  server.listen(port ? Number(port) : 443, bind)
  try {
    await once(server, 'listening')
  } catch {
    sources.close()
    throw new SetupError('The address is unavailable.')
  }
  if (port === '0') {
    const address = server.address()
    if (address && typeof address === 'object') origin = 'https://127.0.0.1:' + address.port
  }
  host = new URL(origin).host
  return { origin, close }
}
