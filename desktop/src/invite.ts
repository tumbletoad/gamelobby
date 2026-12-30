const sizeLimit = 1_000_000
const timeout = 5000

export function parseInvite(text: string): { origin: string; code: string } | null {
  const url = text.length <= 512 ? URL.parse(text.trim()) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null
  if (url.username || url.password || url.pathname !== '/' || url.search) return null
  if (url.port === '0' || ['0.0.0.0', '[::]'].includes(url.hostname)) return null
  const code = /^#join=([a-z0-9]{8})$/i.exec(url.hash)?.[1]
  return code ? { origin: url.origin, code: code.toUpperCase() } : null
}

/** The catalog revision a lobby serves, or null if this is not a reachable lobby. */
export async function revision(origin: string, fetch: typeof globalThis.fetch): Promise<string | null> {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeout)
  try {
    // A redirect could lead the check to a host the player never agreed to.
    const res = await fetch(origin + '/catalog.json', {
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: stop.signal
    })
    if (!res.ok || !res.body) return null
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
    const catalog = JSON.parse(Buffer.concat(chunks).toString())
    return typeof catalog?.revision === 'string' ? catalog.revision : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
