import { packageLimit } from '../sdk/catalog'
import type { Resource } from '../shared/package'

const name = 'gamelobby-packages-v2'
const store = 'files'
let opening: Promise<IDBDatabase | null> | undefined

function open(): Promise<IDBDatabase | null> {
  if (!opening) opening = new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(store)
    request.onerror = () => reject(request.error)
    request.onblocked = () => resolve(null)
    request.onsuccess = () => {
      const db = request.result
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

export async function packageStorage() {
  const db = await open()
  const keys = db && await run(db, 'readonly', files => files.getAllKeys()).catch(() => null)
  let bytes = used
  for (const pair of keys ?? []) {
    if (Array.isArray(pair) && typeof pair[1] === 'number') bytes += pair[1]
  }
  return { bytes, persistent: !!keys && memory.size === 0 }
}

export async function clearPackageCache() {
  const db = await open()
  if (db) await run(db, 'readwrite', files => files.clear())
  memory.clear()
  used = 0
}
