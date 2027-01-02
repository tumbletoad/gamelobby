const timeout = 5000

type Invite = { origin: string; code: string }

export function parseInvite(text: string): Invite | null {
  const url = text.length <= 512 ? URL.parse(text.trim()) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null
  if (url.username || url.password || url.pathname !== '/' || url.search) return null
  if (url.port === '0' || ['0.0.0.0', '[::]'].includes(url.hostname)) return null
  const code = /^#join=([a-z0-9]{8})$/i.exec(url.hash)?.[1]
  return code ? { origin: url.origin, code: code.toUpperCase() } : null
}

/**
 * Hands an invitation that this app cannot join to the system browser. The page can only ask for it.
 * The address comes from the check that offered it, written anew from its parts.
 */
export function createHandover(openExternal: (link: string) => Promise<void>) {
  let link: string | null = null
  return {
    offer(invite: Invite | null) { link = invite && `${invite.origin}/#join=${invite.code}` },
    open: async () => !!link && openExternal(link).then(() => true, () => false)
  }
}

/** The revision a lobby serves, or null if this is not a reachable lobby. */
export async function revision(origin: string, fetch: typeof globalThis.fetch): Promise<string | null> {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeout)
  async function read(path: string, sizeLimit: number): Promise<string | null> {
    // A redirect could lead the check to a host the player never agreed to.
    const res = await fetch(origin + path, {
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: stop.signal
    })
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      // An older lobby has the revision only in its catalog.
      return res.status === 404 && path === '/revision.json' ? read('/catalog.json', 1_000_000) : null
    }
    if (!res.body) return null
    const reader = res.body.getReader()
    stop.signal.addEventListener('abort', () => void reader.cancel().catch(() => {}))
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (stop.signal.aborted) return null
      if (done) break
      size += value.byteLength
      if (size > sizeLimit) {
        stop.abort()
        return null
      }
      chunks.push(value)
    }
    const answer = JSON.parse(Buffer.concat(chunks).toString())
    return typeof answer?.revision === 'string' ? answer.revision : null
  }
  try {
    return await read('/revision.json', 1000)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
