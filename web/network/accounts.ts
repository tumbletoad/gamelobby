import { accountBytes, accountPath, accountReply, accountRequest, type AccountRequest } from '../../shared/accounts'

type Failure = { type: 'offline' | 'invalid' | 'busy' }

function failure(type: string): Failure {
  return { type: type === 'busy' || type === 'invalid' ? type : 'offline' }
}

export interface Session {
  type: 'session'
  expiresAt: number
  status(): Promise<{ type: 'active' } | Failure>
  revoke(): Promise<{ type: 'revoked' } | Failure>
}

export interface Pending {
  type: 'pending'
  verify(code: string): Promise<Session | Failure>
}

async function read(response: Response) {
  if (!response.body || response.headers.get('content-type') !== 'application/json' ||
      response.headers.get('cache-control') !== 'no-store') {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(accountBytes)
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown
    if (length + value.length > accountBytes) {
      await reader.cancel()
      return
    }
    bytes.set(value, length)
    length += value.length
  }
}

/** Call only from the trusted account shell. Keep credentials inside these closures. */
export function accountClient(origin: string) {
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) ||
      Number(origin.split(':')[2]) > 65535 || (typeof location !== 'undefined' && location.origin !== origin)) {
    throw new Error('Invalid loopback account origin.')
  }
  const offline = { type: 'offline' } as const
  async function send(input: AccountRequest, token?: string) {
    const request = accountRequest(input)
    if (!request) return { type: 'invalid' } as const
    try {
      const headers = new Headers({ 'Content-Type': 'application/json', Origin: origin })
      if (token) headers.set('Authorization', 'Bearer ' + token)
      const response = await fetch(origin + accountPath, {
        method: 'POST', headers, body: JSON.stringify(request), credentials: 'omit',
        redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)
      })
      return accountReply(await read(response), response.status, request.type) ?? offline
    } catch {
      return offline
    }
  }

  function session(token: string, expiresAt: number): Session {
    return {
      type: 'session', expiresAt,
      async status() {
        if (!token) return { type: 'invalid' }
        const { type } = await send({ type: 'status' }, token)
        if (type === 'invalid') token = ''
        if (!token) return { type: 'invalid' }
        return type === 'active' ? { type } : failure(type)
      },
      async revoke() {
        if (!token) return { type: 'revoked' }
        const { type } = await send({ type: 'revoke' }, token)
        if (type === 'revoked') token = ''
        return type === 'revoked' ? { type } : failure(type)
      }
    }
  }

  async function request(email: string): Promise<Pending | Failure> {
    const result = await send({ type: 'request', email })
    if (result.type !== 'pending') return failure(result.type)
    return {
      type: 'pending',
      async verify(code) {
        const reply = await send({ type: 'verify', challenge: result.challenge, code })
        if (reply.type === 'session') return session(reply.token, reply.expiresAt)
        return failure(reply.type)
      }
    }
  }

  return { request }
}
