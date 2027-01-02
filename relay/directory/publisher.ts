import { addAbortListener } from 'node:events'
import { WebSocket } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import { listingId, serverName, type Publication, type ServerListing } from '../../shared/directory'
import { record } from '../../shared/protocol'
import { envelopeLimit, handshakeMs, secret } from '../wire'
import { compatibleCatalog, validDirectoryOrigin } from './list'
import { linkLimits, readPublication, refreshWindowMs } from './publication'
import type { DirectoryLease } from './service'

interface Options {
  catalog: Catalog
  origin: string
  /** Local operator configuration only. A party or browser cannot choose this credential. */
  credential(approval: AbortSignal): string | undefined
}

export interface LinkedLease extends Omit<DirectoryLease, 'renew'> {
  announce(publication: Publication): Promise<boolean>
}

function snapshot(catalog: Catalog, value: Publication) {
  const server = readPublication(catalog, value)
  if (typeof server === 'number') return
  const text = JSON.stringify({ public: true, revision: catalog.revision, server })
  if (Buffer.byteLength(text) <= envelopeLimit) return { text, server }
}

/** A trusted player host dials one fixed directory. It never follows a listing or a redirect. */
export function publisherDirectory({ catalog, origin, credential }: Options) {
  if (!validDirectoryOrigin(origin) || !compatibleCatalog(catalog)) throw new Error('Invalid directory configuration')

  async function connect(owner: AbortSignal, initial: Publication, shutdown: AbortSignal): Promise<LinkedLease | undefined> {
    if (!(owner instanceof AbortSignal) || owner.aborted || shutdown.aborted) return
    const first = snapshot(catalog, initial)
    if (!first) return
    let ws: WebSocket
    try {
      const key = credential(owner)
      if (!secret(key) || owner.aborted || shutdown.aborted) return
      ws = new WebSocket(origin.replace('http:', 'ws:') + '/publication', {
        ...linkLimits, agent: false, followRedirects: false, handshakeTimeout: handshakeMs,
        headers: { Authorization: 'Bearer ' + key }
      })
    } catch {
      return
    }

    const ended = new AbortController()
    const watch = addAbortListener(AbortSignal.any([owner, shutdown]), close)
    let row: ServerListing | undefined
    let waiting: ((reply?: string) => void) | undefined
    let expires = performance.now() + refreshWindowMs
    let deadline = expires
    let timer: NodeJS.Timeout

    function close(): undefined {
      if (ended.signal.aborted) return
      watch[Symbol.dispose]()
      clearTimeout(timer)
      ended.abort()
      waiting?.()
      waiting = undefined
      ws.terminate()
    }

    function active() {
      if (ws.readyState > WebSocket.OPEN || performance.now() >= deadline) close()
      return !ended.signal.aborted
    }

    function expireAt(time: number) {
      clearTimeout(timer)
      deadline = time
      timer = setTimeout(close, Math.ceil(time - performance.now()))
    }

    // At most one outstanding frame. A stalled exchange cannot extend the previous lease.
    function exchange(text: string) {
      return new Promise<string | undefined>(resolve => {
        waiting = resolve
        expireAt(Math.min(performance.now() + handshakeMs, expires))
        if (ws.readyState === WebSocket.CONNECTING) ws.once('open', () => ws.send(text))
        else ws.send(text)
      })
    }

    ws.on('error', close)
    ws.on('close', close)
    ws.on('message', (data, binary) => {
      if (binary || !Buffer.isBuffer(data) || !waiting || !active()) return close()
      waiting(data.toString())
      waiting = undefined
      expireAt(expires)
    })

    const reply = await exchange(first.text)
    if (!reply || !active()) return close()
    let reservation: unknown
    try {
      reservation = JSON.parse(reply)
    } catch {
      return close()
    }
    if (!record(reservation) || Object.keys(reservation).length !== 2 || reservation.revision !== catalog.revision ||
        typeof reservation.id !== 'string' || !listingId.test(reservation.id)) return close()
    const { id } = reservation
    return {
      id, signal: ended.signal, close,
      current: () => active() && row ? { ...row } : undefined,
      async announce(publication) {
        if (!active() || waiting) return false
        const update = snapshot(catalog, publication)
        if (!update) return false
        const sent = performance.now()
        const reply = await exchange(update.text)
        if (!active() || reply === 'busy') return false
        if (reply !== 'ok') {
          close()
          return false
        }
        row = { ...update.server, id, name: serverName(id) }
        expires = sent + refreshWindowMs
        expireAt(expires)
        return true
      }
    }
  }
  return { connect }
}
