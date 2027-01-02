import { addAbortListener } from 'node:events'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import type { Publication } from '../../shared/directory'
import { budget } from '../operator-limits'
import { handshakeMs, secret } from '../wire'
import { linkLimits, readPublication } from './publication'
import type { DirectoryLease } from './service'

interface Operator {
  catalog: Catalog
  approve(bearer: string): AbortSignal | undefined
  requests(): boolean
  reserve(owner: AbortSignal, initial: Publication): DirectoryLease | undefined
}

/** One connection owns one reservation. Losing it withdraws only that listing. */
export function acceptPublishers(http: Server, host: string, operator: Operator) {
  const links = new WebSocketServer({ ...linkLimits, noServer: true })

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const { headers, headersDistinct } = req
    const key = headers.authorization?.startsWith('Bearer ') && headers.authorization.slice(7)
    // Keep at least half the listener capacity available for short HTTP requests.
    if (!operator.requests() || links.clients.size >= http.maxConnections / 2 ||
        req.method !== 'GET' || req.url !== '/publication' || req.socket.remoteAddress !== '127.0.0.1' ||
        headersDistinct.host?.length !== 1 || headers.host !== host ||
        headersDistinct.authorization?.length !== 1 || !secret(key) ||
        ['origin', 'cookie', 'proxy-authorization', 'sec-websocket-protocol', 'content-length',
          'transfer-encoding', 'content-encoding'].some(name => headers[name] !== undefined)) return socket.destroy()
    try {
      const owner = operator.approve(key)
      if (!(owner instanceof AbortSignal) || owner.aborted) return socket.destroy()
      links.handleUpgrade(req, socket, head, ws => bind(ws, owner))
    } catch {
      socket.destroy()
    }
  }

  function bind(ws: WebSocket, owner: AbortSignal) {
    const accepts = budget(2, 8)
    let lease: DirectoryLease | undefined
    const timer = setTimeout(close, handshakeMs)
    let watch = addAbortListener(owner, close)
    function close() {
      clearTimeout(timer)
      watch[Symbol.dispose]()
      lease?.close()
      ws.terminate()
    }
    ws.on('error', close)
    ws.on('close', close)
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN || binary || !Buffer.isBuffer(data) || ws.bufferedAmount) return close()
      let frame: unknown
      try {
        frame = JSON.parse(data.toString())
      } catch {
        return close()
      }
      const { catalog } = operator
      const server = readPublication(catalog, frame)
      if (typeof server === 'number') return close()
      const update = { public: true, revision: catalog.revision, server } as const
      if (lease) {
        const accepted = accepts() && lease.renew(update)
        if (!lease.signal.aborted) ws.send(accepted ? 'ok' : 'busy')
        return
      }
      lease = operator.reserve(owner, update)
      if (!lease) return close()
      clearTimeout(timer)
      watch[Symbol.dispose]()
      watch = addAbortListener(lease.signal, close)
      ws.send(JSON.stringify({ id: lease.id, revision: catalog.revision }))
    })
  }

  http.on('upgrade', upgrade)
  return () => {
    http.off('upgrade', upgrade)
    for (const ws of links.clients) ws.terminate()
    links.close()
  }
}
