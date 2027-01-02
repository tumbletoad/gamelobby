import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { localLobby } from '../../server/directory'
import {
  accountBytes, accountPath, accountRequest, settingsBytes, settingsPath, type AccountReply, type SettingsReply, type SyncCatalog
} from '../../shared/accounts'
import { budget } from '../operator-limits'
import { createAccounts, type AccountOptions } from './service'

function reply(res: ServerResponse, result: AccountReply | SettingsReply) {
  const status = result.type === 'invalid' ? 400 : result.type === 'busy' ? 429 : result.type === 'conflict' ? 409 : 200
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close'
  })
  res.end(JSON.stringify(result))
}

async function body(req: IncomingMessage, length: number) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > length) return
    chunks.push(chunk)
  }
  if (bytes !== length) return
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown
}

function accountHandler(accounts: Pick<ReturnType<typeof createAccounts>, 'handle' | 'settings'>, sync: boolean) {
  const allow = budget(8, 64)
  let active = 0
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!allow() || active >= 32) return reply(res, { type: 'busy' })
    const headers = req.headersDistinct
    const length = Number(req.headers['content-length'])
    const auth = req.headers.authorization
    const settings = req.url === settingsPath && sync
    if (req.method !== 'POST' || (!settings && req.url !== accountPath) || !localLobby(req) ||
        headers.origin?.length !== 1 || req.headers.origin !== 'http://' + req.headers.host ||
        (req.headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin' || headers['proxy-authorization'] ||
        headers['content-type']?.length !== 1 || req.headers['content-type'] !== 'application/json' ||
        headers['content-encoding'] || headers['transfer-encoding'] || !Number.isInteger(length) ||
        length < 1 || length > (settings ? settingsBytes : accountBytes) || (settings && !auth) ||
        (auth !== undefined && (headers.authorization?.length !== 1 || !/^Bearer [a-f0-9]{64}$/.test(auth)))) {
      return reply(res, { type: 'invalid' })
    }
    active++
    const timeout = setTimeout(() => req.destroy(), 5000).unref()
    let input: unknown
    try {
      input = await body(req, length)
    } catch {
      if (!res.destroyed) reply(res, { type: 'invalid' })
      return
    } finally {
      clearTimeout(timeout)
      active--
    }
    if (res.destroyed) return
    try {
      const token = auth?.slice(7)
      reply(res, settings ? accounts.settings(input, token) : accounts.handle(input, token))
    } catch {
      reply(res, { type: 'busy' })
    }
  }
}

/** The local trial has one temporary store and no mail adapter. Both the lobby
 * and the approval tab use the same address rules and delivery budget. */
export function terminalAccounts(sync: SyncCatalog, print: (digits: string) => void) {
  const service = createAccounts({ sync, deliver: async ({ code }) => print(code) })
  function handle(value: unknown, token?: unknown): AccountReply {
    const input = accountRequest(value)
    if (!input || input.type === 'request' && !input.email.endsWith('@example.test')) return { type: 'invalid' }
    return service.handle(input, token)
  }
  const serve = accountHandler({ handle, settings: service.settings }, true)
  return { terminal: true as const, handle, serve, resolve: service.resolve, close: service.close }
}

/** Explicit test listener. No external bind option, CORS or public identity route. */
export async function listenAccounts(options: AccountOptions) {
  const accounts = createAccounts(options)
  let host: string
  const server = createServer({
    maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000
  }, accountHandler(accounts, !!options.sync))
  server.maxConnections = 32
  server.maxRequestsPerSocket = 1
  server.on('clientError', (_error, socket) => socket.destroy())
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No account listener.')
    host = '127.0.0.1:' + address.port
  } catch (error) {
    server.close()
    accounts.close()
    throw error
  }
  return {
    origin: 'http://' + host,
    resolve: accounts.resolve,
    async close() {
      accounts.close()
      const done = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await done
    }
  }
}
