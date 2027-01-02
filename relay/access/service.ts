import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { accountRequest, opaque } from '../../shared/accounts'
import { listingId, serverName, type ServerListing } from '../../shared/directory'
import { record } from '../../shared/protocol'
import type { createAccounts } from '../accounts/service'
import { soloApprovalMs } from '../admission/service'
import { budget } from '../operator-limits'
import { busyHtml, html, policy } from './page'

export type AccessAccounts = Pick<ReturnType<typeof createAccounts>, 'handle'> & { terminal?: true }

interface Options {
  origin: string
  accounts?: AccessAccounts
}

type Wait = 'full' | 'reconnecting'

interface Request {
  server: ServerListing
  choice: 'play' | 'watch'
  signal: AbortSignal
  /** Called once. Only a successful handoff transfers the account session to the operator. */
  settled?(approved: boolean): void
  approve(account: string | undefined, password: string | undefined,
    check: { signal: AbortSignal; current(): boolean }): Promise<boolean | Wait>
}

interface Visit {
  key: string
  requiresAccount: boolean
  name: string
  choice: Request['choice']
  password: boolean
  approve: Request['approve']
  step: 'open' | 'email' | 'code' | 'password' | 'checking' | 'approved' | Wait
  signal: AbortSignal
  turn: number
  tries: number
  pending?: string
  account?: string
  checking?: ServerResponse
  remaining(): number
  limitWait(start: number, wallStart: number): void
  stop(): void
}

function reply(res: ServerResponse, status: number, result: object = {}) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(result)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function read(req: IncomingMessage, length: number) {
  const timer = setTimeout(() => req.destroy(), 5000).unref()
  try {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > length) return
      chunks.push(chunk)
    }
    if (bytes !== length) return
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown
  } catch {
    return
  } finally {
    clearTimeout(timer)
  }
}

/** Mount only on the trusted operator's dedicated loopback origin. */
export function createAccessPages({ origin, accounts }: Options) {
  const page = html(accounts?.terminal)
  const host = new URL(origin).host
  if (origin !== 'http://' + host || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(host)) {
    throw new Error('Expected a dedicated loopback origin')
  }
  const visits = new Map<string, Visit>()
  const issueBudget = budget(8, 64)
  const views = budget(32, 256)
  const requests = budget(32, 256)
  let active = 0
  let closed = false

  function issue({ server, choice, signal, approve, settled }: Request): string | undefined {
    if (closed || signal.aborted || visits.size >= 64 || !issueBudget() ||
        (choice !== 'play' && choice !== 'watch') || typeof server.id !== 'string' ||
        !listingId.test(server.id) || server.name !== serverName(server.id) ||
        typeof server.accountsOnly !== 'boolean' || typeof server.password !== 'boolean' ||
        (server.accountsOnly ? !accounts : !server.password)) return
    const challenge = randomBytes(32).toString('base64url')
    const controller = new AbortController()
    let elapsed = performance.now() + 90_000
    let wall = Date.now() + 90_000
    const visit: Visit = {
      key: challenge, requiresAccount: server.accountsOnly, name: server.name, choice, approve, password: server.password,
      signal: controller.signal, step: 'open', turn: 0, tries: 0,
      remaining: () => signal.aborted || closed ? 0 : Math.min(elapsed - performance.now(), wall - Date.now()),
      limitWait(start, wallStart) {
        // Count from before the check, so the page cannot outlive the one-use permit.
        elapsed = Math.min(elapsed, start + soloApprovalMs)
        wall = Math.min(wall, wallStart + soloApprovalMs)
        clearTimeout(timer)
        timer = setTimeout(visit.stop, Math.ceil(visit.remaining())).unref()
      },
      stop() {
        if (visits.get(visit.key) !== visit) return
        clearTimeout(timer)
        listener[Symbol.dispose]()
        visits.delete(visit.key)
        if (visit.step !== 'approved') controller.abort()
        if (visit.checking) {
          // A disconnect can have an arbitrary reason. Only report public server states.
          const reason = signal.reason
          const known = reason === 'changed' || reason === 'gone' || reason === 'full' || reason === 'reconnecting'
          reply(visit.checking, 410, known ? { reason } : {})
        }
        if (visit.account) {
          const token = visit.account
          delete visit.account
          try { accounts?.handle({ type: 'revoke' }, token) } catch { /* Never expose adapter errors. */ }
        }
        settled?.(visit.step === 'approved')
      }
    }
    visits.set(challenge, visit)
    let timer = setTimeout(visit.stop, 90_000).unref()
    const listener = addAbortListener(signal, visit.stop)
    return challenge
  }

  async function submit(input: unknown, res: ServerResponse) {
    if (!record(input) || typeof input.tab !== 'string' || !/^[a-f0-9]{64}$/.test(input.tab)) return reply(res, 400)
    const { tab, open, step, turn, value } = input
    const size = Object.keys(input).length
    const opening = typeof open === 'string'
    if (opening && (!/^[\w-]{43}$/.test(open) || size !== 2 || visits.has(tab))) return reply(res, 400)
    const visit = visits.get(opening ? open : tab)
    if (!visit) return reply(res, 410)
    const end = (status: number) => {
      reply(res, status, status === 200 ? { step: 'approved' } : {})
      visit.stop()
    }
    if (visit.remaining() <= 0) return end(410)
    const prompt = (retry = false) => {
      const remaining = Math.ceil(visit.remaining())
      if (remaining <= 0 || visits.get(tab) !== visit) return end(410)
      if (retry && ++visit.tries >= (visit.step === 'code' ? 5 : 3)) return end(403)
      reply(res, 200, { name: visit.name, choice: visit.choice, password: visit.password,
        step: visit.step, turn: ++visit.turn, retry, remaining })
    }
    if (opening) {
      visits.delete(open)
      visit.key = tab
      visits.set(tab, visit)
      visit.step = visit.requiresAccount ? 'email' : 'password'
      return prompt()
    }
    if (size !== 4 || typeof value !== 'string') return reply(res, 400)
    if (step !== visit.step || turn !== visit.turn || step === 'checking' || step === 'open') return reply(res, 409)
    try {
      if (step === 'email') {
        const request = accountRequest({ type: 'request', email: value })
        if (!request) return prompt(true)
        const result = accounts?.handle(request)
        if (result?.type === 'invalid') return prompt(true)
        if (result?.type !== 'pending' || !opaque(result.challenge)) return end(503)
        visit.pending = result.challenge
        visit.step = 'code'
        visit.tries = 0
        return prompt()
      }
      if (step === 'code') {
        const request = accountRequest({ type: 'verify', challenge: visit.pending, code: value })
        const result = request && accounts?.handle(request)
        if (!result || result.type === 'invalid') return prompt(true)
        if (result.type !== 'session' || !opaque(result.token)) return end(503)
        visit.account = result.token
        delete visit.pending
        if (visit.password) {
          visit.step = 'password'
          visit.tries = 0
          return prompt()
        }
      }
      const waiting = step === 'full' || step === 'reconnecting'
      if (waiting && value !== '') return reply(res, 400)
      if (step === 'password' && (!value.length || value.length > 128 || /[\ud800-\udfff]/u.test(value))) return prompt(true)
      if (visit.remaining() <= 0 || visits.get(tab) !== visit) return end(410)
      visit.step = 'checking'
      visit.checking = res
      // Bind current() to this attempt. Earlier password checks stay stale even during a retry.
      const current = () => {
        if (visit.checking !== res || visits.get(tab) !== visit) return false
        if (visit.remaining() > 0 && !res.destroyed && !res.writableEnded && res.socket && !res.socket.destroyed) return true
        visit.stop()
        return false
      }
      res.once('close', visit.stop)
      const start = performance.now()
      const wallStart = Date.now()
      let approved: boolean | Wait
      try {
        if (!current()) return end(410)
        approved = await visit.approve(visit.account, step === 'password' ? value : undefined, { signal: visit.signal, current })
        if (!current()) return end(410)
      } finally {
        res.off('close', visit.stop)
        delete visit.checking
      }
      if (approved === true) {
        visit.step = 'approved'
        delete visit.account // The operator owns the session for the rest of this visit.
        return end(200)
      }
      if (approved === 'full' || approved === 'reconnecting') {
        if (!waiting) visit.limitWait(start, wallStart)
        visit.step = approved
        return prompt()
      }
      if (!visit.password || waiting) return end(403)
      visit.step = 'password'
      prompt(true)
    } catch {
      end(503)
    }
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Connection', 'close')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', policy)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const h = req.headersDistinct
    if (req.url !== '/access' || h.host?.length !== 1 || h.host[0] !== host ||
        h['transfer-encoding'] || h['content-encoding'] || h.authorization) return reply(res, 400)
    if (req.method === 'GET' && !h['content-length']) {
      const busy = closed || !views() || active >= 16
      res.writeHead(busy ? 429 : 200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(busy ? busyHtml : page)
      return
    }
    const length = Number(req.headers['content-length'])
    if (req.method !== 'POST' || h.origin?.length !== 1 || h.origin[0] !== origin ||
        h['content-type']?.length !== 1 || h['content-type'][0] !== 'application/json' ||
        h['content-length']?.length !== 1 || !Number.isInteger(length) ||
        length < 1 || length > 1024) return reply(res, 400)
    if (closed || !requests() || active >= 16) return reply(res, 429)
    active++
    void read(req, length).then(input => {
      if (!res.destroyed) return submit(input, res)
    }).catch(() => reply(res, 503)).finally(() => { active-- })
  }

  function close() {
    closed = true
    for (const visit of visits.values()) visit.stop()
  }

  return { issue, handle, close }
}
