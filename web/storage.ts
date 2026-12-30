import { packageLimit } from '../sdk/catalog'
import type { Resource } from '../shared/package'
import { fileIndexDigest } from './release'

const name = 'gamelobby-packages-v2'
const store = 'files'
let opening: Promise<IDBDatabase | null> | undefined

function open(): Promise<IDBDatabase | null> {
  if (!opening) opening = new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(store)
    request.onerror = () => reject(request.error)
    let blocked = false
    request.onblocked = () => { blocked = true; resolve(null) }
    request.onsuccess = () => {
      const db = request.result
      if (blocked) return db.close()
      db.onversionchange = () => { db.close(); opening = undefined }
      db.onclose = () => { opening = undefined }
      resolve(db)
    }
  }).catch(() => null)
  return opening
}

function run<T>(db: IDBDatabase, mode: IDBTransactionMode, action: (files: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode)
    const request = action(tx.objectStore(store))
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error)
  })
}

// Some WebKit contexts reject IndexedDB writes of Blob values. Store raw
// ArrayBuffers and count their lengths from the keys without reading the data.
const key = ({ digest, bytes }: Resource) => [digest, bytes]

// If storage is blocked or out of quota, keep at most a core and a map in
// memory. A failed cache write must never prevent a match.
const memory = new Map<string, ArrayBuffer>()
let used = 0

type FileIndex = Record<string, string[]>

function isIndex(value: unknown): value is FileIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.every(([game, files]) => /^[a-z][a-z0-9-]{0,47}$/.test(game) &&
    Array.isArray(files) && files.length > 0 &&
    files.every(hash => typeof hash === 'string' && /^[a-zA-Z0-9+/]{64}$/.test(hash)))
}

// Different hosts can take turns at the same address. Only replace what we
// know about games in this release. An absent game may come back tomorrow.
const indexKey = 'games'
let cleared = 0
export async function removeObsolete() {
  if (!fileIndexDigest) return
  const generation = cleared
  const db = await open()
  if (!db) return
  const seen = await run(db, 'readonly', files => files.get(indexKey))
  if (seen?.digest === fileIndexDigest) return
  // The host can restart between the page and this request. A different
  // release's file list must never decide what this page can discard.
  const response = await fetch('/files.json', {
    mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    integrity: 'sha384-' + fileIndexDigest
  })
  if (!response.ok) return
  const current: unknown = await response.json()
  if (generation !== cleared || !isIndex(current)) return

  // A string key cannot collide with [digest, bytes]. Serialize the read,
  // update and cleanup across tabs, without loading any of the file bodies.
  await run(db, 'readwrite', files => {
    const read = files.get(indexKey)
    read.onsuccess = () => {
      // Another tab installed a release while our response was in flight.
      if (read.result?.digest !== seen?.digest) return
      const previous: FileIndex = isIndex(read.result?.games) ? read.result.games : {}
      const next = { ...previous, ...current }
      const obsolete = new Set(Object.values(previous).flat())
      for (const list of Object.values(next)) for (const hash of list) obsolete.delete(hash)
      files.put({ digest: fileIndexDigest, games: next }, indexKey)
      if (!obsolete.size) return
      const keys = files.getAllKeys()
      keys.onsuccess = () => {
        for (const key of keys.result) {
          if (Array.isArray(key) && typeof key[0] === 'string' && obsolete.has(key[0])) files.delete(key)
        }
      }
    }
    return read
  })
}

export async function saved(file: Resource): Promise<ArrayBuffer | undefined> {
  const bytes = memory.get(file.digest)
  if (bytes) {
    memory.delete(file.digest)
    memory.set(file.digest, bytes)
    return bytes
  }
  const db = await open()
  if (!db) return
  const result = await run(db, 'readonly', files => files.get(key(file))).catch(() => undefined)
  if (result instanceof ArrayBuffer) return result
}

export async function remember(file: Resource, bytes: ArrayBuffer) {
  const db = await open()
  if (db && await run(db, 'readwrite', files => files.put(bytes, key(file))).catch(() => false)) return
  used -= memory.get(file.digest)?.byteLength ?? 0
  memory.set(file.digest, bytes)
  used += bytes.byteLength
  for (const [hash, entry] of memory) {
    if (used <= 2 * packageLimit) break
    memory.delete(hash)
    used -= entry.byteLength
  }
}

export async function inventory() {
  const db = await open()
  const keys = db && await run(db, 'readonly', files => files.getAllKeys()).catch(() => null)
  const sizes = new Map<string, number>()
  for (const pair of keys ?? []) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'number') sizes.set(pair[0], pair[1])
  }
  for (const [digest, data] of memory) sizes.set(digest, data.byteLength)
  const bytes = Array.from(sizes.values()).reduce((a, b) => a + b, 0)
  return { bytes, persistent: !!keys && memory.size === 0, has: (file: Resource) => sizes.get(file.digest) === file.bytes }
}

export async function clearPackageCache() {
  cleared++
  const db = await open()
  if (db) await run(db, 'readwrite', files => files.clear())
  memory.clear()
  used = 0
}
