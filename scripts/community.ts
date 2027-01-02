import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { terminalAccounts } from '../relay/accounts/http'
import { listenCommunity } from '../relay/hosting/operator'
import { serveSite } from '../server/assets'
import { localLobby, localRead } from '../server/directory'
import type { PublicOffer } from '../server/room/public'
import { attachRooms } from '../server/rooms'
import { accountPath, accountsHeader, settingsPath } from '../shared/accounts'
import { portable } from '../shared/sync'
import { stageDesktop } from './release'

/** One local trial, one checked release, one approval in the host's terminal. */
export async function localCommunity(directory: string, printCode?: (digits: string) => void) {
  const root = await realpath(directory)
  const audit = join(root, '.audit')
  await mkdir(audit, { recursive: true })
  if (await realpath(audit) !== audit) throw new Error('Expected a local staging directory')
  const dist = join(root, 'dist')
  if (await realpath(dist) !== dist) throw new Error('Expected a local release')
  const out = await mkdtemp(join(audit, 'community-'))
  const files = pathToFileURL(out + '/')
  const server = createServer(printCode ? {
    maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000
  } : {})
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const owner = new AbortController()
  let accounts: ReturnType<typeof terminalAccounts> | undefined
  let community: Awaited<ReturnType<typeof listenCommunity>> | undefined
  let first: { code: string; offer(): PublicOffer | undefined } | undefined
  let closing: Promise<void> | undefined

  async function shutdown() {
    owner.abort()
    try {
      await community?.close()
    } finally {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      try {
        accounts?.close()
        await stopped
      } finally {
        await rm(out, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }
  function close() { return closing ??= shutdown() }

  function prepare(code: string) {
    const candidate = first
    first = undefined
    if (owner.signal.aborted || !candidate || candidate.code !== code) return
    const offer = candidate.offer()
    const info = offer?.current()
    if (!offer || !info) return
    let used = false
    return {
      info,
      async publish(password?: string, until?: AbortSignal) {
        if (used || owner.signal.aborted) return
        used = true
        const approval = until ? AbortSignal.any([owner.signal, until]) : owner.signal
        const host = await community!.publish(approval, offer, { accountsOnly: !!accounts, password })
        return host?.signal
      }
    }
  }

  try {
    // All reads after verification use the private copy, even if dist is rebuilt.
    const catalog = await stageDesktop(out, dist)
    const games = new Map(catalog.games.map(({ id }, index) => [id, new URL('game-' + index + '.mjs', files)]))
    // Ordinary trials do not even load SQLite. The operator checks visits in
    // its own tab and never sees the lobby's settings session.
    if (printCode) {
      const { terminalAccounts } = await import('../relay/accounts/http')
      accounts = terminalAccounts(portable(catalog.games), printCode)
    }
    community = await listenCommunity({ catalog, accounts })
    const site = await serveSite(files, [], community)
    server.on('request', (req, res) => {
      if (accounts && (req.url === accountPath || req.url === settingsPath)) {
        void accounts.serve(req, res).catch(() => res.destroy())
        return
      }
      if (accounts && req.method === 'GET' && req.url === '/catalog.json' && localLobby(req) && localRead(req)) {
        res.setHeader(accountsHeader, 'terminal')
      }
      site(req, res)
    })
    attachRooms(server, catalog, games, [], community, {
      worker: new URL('worker.mjs', files),
      created(code, offer) { first = { code, offer } }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing local address')
    return { origin: 'http://127.0.0.1:' + address.port, prepare, close }
  } catch (error) {
    await close()
    throw error
  }
}
