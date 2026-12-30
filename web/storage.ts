import { packageLimit } from '../sdk/catalog'
import { fileURL, type Resource } from '../shared/package'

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

// Keep every still-playable map, including the ones not chosen this round.
// No file needs to be read and a failed inventory request leaves the cache intact.
export async function removeObsolete() {
  const db = await open()
  if (!db) return
  const keys = await run(db, 'readonly', files => files.getAllKeys())
  if (!keys.length) return
  const response = await fetch('/files.json', {
    mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok) return
  const inventory: unknown = await response.json()
  if (!Array.isArray(inventory) || !inventory.length ||
    !inventory.every(path => typeof path === 'string' && /^\/files\/[a-zA-Z0-9_-]{64}$/.test(path))) return
  const active = new Set(inventory)
  const obsolete = keys.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' &&
    !active.has(fileURL(pair[0])))
  if (obsolete.length) await run(db, 'readwrite', files => {
    // Requests issued in a single transaction commit together.
    const first = files.delete(obsolete[0])
    for (let i = 1; i < obsolete.length; i++) files.delete(obsolete[i])
    return first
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
  const db = await open()
  if (db) await run(db, 'readwrite', files => files.clear())
  memory.clear()
  used = 0
}
