import {
  accountBytes, accountPath, accountReply, accountRequest, settingsPath, settingsReply, settingsRequest, snapshotBytes,
  type AccountRequest, type PreferenceChanges, type SettingsReply, type SettingsRequest, type SyncCatalog
} from '../../shared/accounts'

type Failure = { type: 'offline' | 'invalid' | 'busy' }

function failure(type: string): Failure {
  return { type: type === 'busy' || type === 'invalid' ? type : 'offline' }
}

export interface Session {
  type: 'session'
  expiresAt: number
  status(): Promise<{ type: 'active' } | Failure>
  revoke(): Promise<{ type: 'revoked' } | Failure>
  readSettings(): Promise<SettingsReply | Failure>
  updateSettings(version: number, changes: PreferenceChanges): Promise<SettingsReply | Failure>
  eraseSettings(version: number): Promise<SettingsReply | Failure>
}

export interface Pending {
  type: 'pending'
  verify(code: string): Promise<Session | Failure>
}

async function read(response: Response, limit: number) {
  if (!response.body || response.headers.get('content-type') !== 'application/json' ||
      response.headers.get('cache-control') !== 'no-store') {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown
    if (length + value.length > limit) {
      await reader.cancel()
      return
    }
    bytes.set(value, length)
    length += value.length
  }
}

/** Call only from the trusted account shell. Keep credentials inside these closures. */
export function accountClient(origin: string, sync?: SyncCatalog) {
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) ||
      Number(origin.split(':')[2]) > 65535 || (typeof location !== 'undefined' && location.origin !== origin)) {
    throw new Error('Invalid loopback account origin.')
  }
  const offline = { type: 'offline' } as const
  async function post(path: string, request: AccountRequest | SettingsRequest, token?: string) {
    try {
      const headers = new Headers({ 'Content-Type': 'application/json', Origin: origin })
      if (token) headers.set('Authorization', 'Bearer ' + token)
      const response = await fetch(origin + path, {
        method: 'POST', headers, body: JSON.stringify(request), credentials: 'omit',
        redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)
      })
      return { data: await read(response, path === settingsPath ? snapshotBytes : accountBytes), status: response.status }
    } catch {
      return
    }
  }

  async function send(input: AccountRequest, token?: string) {
    const request = accountRequest(input)
    if (!request) return { type: 'invalid' } as const
    const reply = await post(accountPath, request, token)
    return reply && accountReply(reply.data, reply.status, request.type) || offline
  }

  function session(token: string, expiresAt: number): Session {
    async function settings(input: SettingsRequest): Promise<SettingsReply | Failure> {
      if (!token || !sync) return { type: 'invalid' }
      const request = settingsRequest(input, sync)
      if (!request) return { type: 'invalid' }
      const reply = await post(settingsPath, request, token)
      if (!token) return { type: 'invalid' }
      return reply && settingsReply(reply.data, reply.status, request, sync) || offline
    }

    return {
      type: 'session', expiresAt,
      readSettings: () => settings({ type: 'read' }),
      updateSettings: (version, changes) => settings({ type: 'update', version, changes }),
      eraseSettings: version => settings({ type: 'erase', version }),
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
