import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { accountBytes, accountPath, settingsBytes, settingsPath, type AccountReply, type SettingsReply } from '../../shared/accounts'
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

/** Explicit test listener. No external bind option, CORS or public identity route. */
export async function listenAccounts(options: AccountOptions) {
  const accounts = createAccounts(options)
  const allow = budget(8, 64)
  let host: string
  const server = createServer({
    maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000
  }, async (req, res) => {
    if (!allow()) return reply(res, { type: 'busy' })
    const headers = req.headersDistinct
    const length = Number(req.headers['content-length'])
    const auth = req.headers.authorization
    const settings = req.url === settingsPath && !!options.sync
    if (req.method !== 'POST' || (!settings && req.url !== accountPath) || headers.host?.length !== 1 || req.headers.host !== host ||
        headers.origin?.length !== 1 || req.headers.origin !== 'http://' + host ||
        headers['content-type']?.length !== 1 || req.headers['content-type'] !== 'application/json' ||
        headers['content-encoding'] || headers['transfer-encoding'] || !Number.isInteger(length) ||
        length < 1 || length > (settings ? settingsBytes : accountBytes) || (settings && !auth) ||
        (auth !== undefined && (headers.authorization?.length !== 1 || !/^Bearer [a-f0-9]{64}$/.test(auth)))) {
      return reply(res, { type: 'invalid' })
    }
    let input: unknown
    try {
      input = await body(req, length)
    } catch {
      return reply(res, { type: 'invalid' })
    }
    try {
      const token = auth?.slice(7)
      reply(res, settings ? accounts.settings(input, token) : accounts.handle(input, token))
    } catch {
      reply(res, { type: 'busy' })
    }
  })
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
