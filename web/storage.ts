import { packageLimit } from '../sdk/catalog'
import { groupFiles, type Resource } from '../shared/package'
import { combine, digests, installs, summarize, unreferenced, validLibrary, type Installs } from './package-index'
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

const indexKey = 'games'
const ownerKey = 'installs'
const epochKey = 'removals'
let cleared = 0
let fallback: Installs = {}

function forget(hashes: Set<string>) {
  for (const hash of hashes) {
    used -= memory.get(hash)?.byteLength ?? 0
    memory.delete(hash)
  }
}

function deleteKeys(files: IDBObjectStore, keys: IDBValidKey[], hashes: Set<string>) {
  for (const pair of keys) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && hashes.has(pair[0])) files.delete(pair)
  }
}

// Older releases recorded all game digests, without map boundaries.
function legacy(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([game, files]) => /^[a-z][a-z0-9-]{0,47}$/.test(game) &&
    Array.isArray(files) && files.every(hash => typeof hash === 'string' && /^[a-zA-Z0-9+/]{64}$/.test(hash))))
}

// Different hosts can take turns at the same address. Only replace what we
// know about games in this release. An absent game may come back tomorrow.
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
  if (!response.ok) throw new Error('Package index unavailable')
  const current: unknown = await response.json()
  if (!validLibrary(current)) throw new Error('Invalid package index')
  if (generation !== cleared) return

  let removed = new Set<string>()
  await run(db, 'readwrite', files => {
    const read = files.get(indexKey)
    const selections = files.get(ownerKey)
    const keys = files.getAllKeys()
    keys.onsuccess = () => {
      if (read.result?.digest !== seen?.digest) return
      const games = legacy(read.result?.games)
      const owned = installs(selections.result)
      const obsolete = new Set(Object.values(games).flat())
      const held = sizesOf(keys.result)
      // Old indexes include every game in a release. Infer ownership from held
      // files only once, including for libraries that return on a later visit.
      const prior = read.result?.legacy
      const migrate = new Set<string>(Array.isArray(prior) ? prior : Object.keys(games))
      for (const [game, groups] of Object.entries(current)) {
        const previous = Object.hasOwn(owned, game) ? owned[game] : undefined
        const upgrade = migrate.delete(game)
        if (previous || upgrade) {
          const selected = Object.entries(groups).filter(([map, files]) => !map ||
            (previous && Object.hasOwn(previous.groups, map)) ||
            (upgrade && files.some(([hash, size]) => held.get(hash) === size)))
          const updated = { ...previous, groups: Object.fromEntries(selected) }
          if (previous || digests(updated.groups).some(hash => held.has(hash))) owned[game] = updated
        }
        games[game] = digests(groups)
      }
      for (const list of Object.values(games)) for (const hash of list) obsolete.delete(hash)
      files.put({ digest: fileIndexDigest, games, legacy: [...migrate] }, indexKey)
      files.put(owned, ownerKey)
      removed = unreferenced([...obsolete], fallback)
      deleteKeys(files, keys.result, removed)
    }
    return read
  })
  forget(removed)
}

// Record the selection before its first asset. An interrupted download can
// then be measured or removed without requesting the descriptor again.
export async function claim(game: string, map: string | undefined, groups: Resource[][],
    signal: AbortSignal): Promise<number | null> {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(game) || (map !== undefined && !/^[a-z][a-z0-9-]{0,47}$/.test(map))) {
    throw new Error('Invalid package ID')
  }
  function add(owned: Installs) {
    if (!Object.hasOwn(owned, game)) owned[game] = { groups: {} }
    const entry = owned[game]
    entry.groups[''] = groupFiles(groups[0])
    if (map !== undefined) entry.groups[map] = groupFiles(groups[1])
  }
  const db = await open()
  signal.throwIfAborted()
  if (db) {
    const epoch = await run(db, 'readwrite', files => {
      const current = files.get(epochKey)
      const read = files.get(ownerKey)
      read.onsuccess = () => {
        if (signal.aborted) return
        const owned = combine(installs(read.result), fallback)
        add(owned)
        files.put(owned, ownerKey)
      }
      return current
    }).catch(() => null)
    if (epoch !== null) {
      if (!signal.aborted) delete fallback[game]
      return epoch ?? 0
    }
  }
  signal.throwIfAborted()
  const previous = Object.hasOwn(fallback, game) ? digests(fallback[game].groups) : []
  add(fallback)
  forget(unreferenced(previous, fallback))
  return null
}

export async function markUsed(game: string) {
  const when = Date.now()
  if (Object.hasOwn(fallback, game)) fallback[game].used = when
  const db = await open()
  if (db) await run(db, 'readwrite', files => {
    const read = files.get(ownerKey)
    read.onsuccess = () => {
      const owned = installs(read.result)
      if (!Object.hasOwn(owned, game)) return
      owned[game].used = when
      files.put(owned, ownerKey)
    }
    return read
  }).catch(() => {})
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

export async function remember(file: Resource, bytes: ArrayBuffer, epoch: number | null = 0, signal?: AbortSignal) {
  const db = await open()
  if (signal?.aborted) return
  if (db && epoch !== null) {
    // A removal in another tab can finish while this file is on the wire.
    // Recheck ownership only when a removal actually intervened.
    const written = await run(db, 'readwrite', files => {
      const current = files.get(epochKey)
      current.onsuccess = () => {
        if ((current.result ?? 0) === epoch) files.put(bytes, key(file))
        else {
          const read = files.get(ownerKey)
          read.onsuccess = () => {
            if (!unreferenced([file.digest], installs(read.result)).size) files.put(bytes, key(file))
          }
        }
      }
      return current
    }).then(() => true, () => false)
    if (written || signal?.aborted) return
  }
  used -= memory.get(file.digest)?.byteLength ?? 0
  memory.set(file.digest, bytes)
  used += bytes.byteLength
  for (const [hash, entry] of memory) {
    if (used <= 2 * packageLimit) break
    memory.delete(hash)
    used -= entry.byteLength
  }
}

function sizesOf(keys: IDBValidKey[]) {
  const sizes = new Map<string, number>()
  for (const pair of keys) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'number' &&
        Number.isSafeInteger(pair[1]) && pair[1] > 0) sizes.set(pair[0], pair[1])
  }
  for (const [digest, data] of memory) sizes.set(digest, data.byteLength)
  return sizes
}

export async function inventory() {
  const db = await open()
  const keys = db && await run(db, 'readonly', files => files.getAllKeys()).catch(() => null)
  const sizes = sizesOf(keys ?? [])
  const bytes = Array.from(sizes.values()).reduce((a, b) => a + b, 0)
  return { bytes, persistent: !!keys && memory.size === 0, has: (file: Resource) => sizes.get(file.digest) === file.bytes }
}

export async function packageInventory() {
  const db = await open()
  if (!db) return summarize(fallback, sizesOf([]))
  let owned: Installs = {}
  let stale = false
  const records = await run(db, 'readonly', files => {
    const release = files.get(indexKey)
    const read = files.get(ownerKey)
    const keys = files.getAllKeys()
    keys.onsuccess = () => {
      owned = installs(read.result)
      stale = !!release.result?.digest && release.result.digest !== fileIndexDigest
    }
    return keys
  }).catch(() => [])
  const result = summarize(combine(owned, fallback), sizesOf(records))
  // When the new index is unavailable, old bytes still occupy space.
  if (stale) for (const entry of Object.values(result)) entry.maps = []
  return result
}

export async function removePackage(game: string, map?: string) {
  const candidates: string[] = []
  function remove(owned: Installs) {
    if (!Object.hasOwn(owned, game)) return
    const { groups } = owned[game]
    if (map === undefined) {
      candidates.push(...digests(groups))
      delete owned[game]
    } else if (map && Object.hasOwn(groups, map)) {
      for (const [digest] of groups[map]) candidates.push(digest)
      delete groups[map]
    }
  }
  const db = await open()
  const next = structuredClone(fallback)
  remove(next)
  let drop = unreferenced(candidates, next)
  if (db) await run(db, 'readwrite', files => {
    const current = files.get(epochKey)
    const read = files.get(ownerKey)
    read.onsuccess = () => {
      const owned = installs(read.result)
      remove(owned)
      drop = unreferenced(candidates, next, owned)
      files.put(owned, ownerKey)
      files.put((current.result ?? 0) + 1, epochKey)
      if (drop.size) {
        const keys = files.getAllKeys()
        keys.onsuccess = () => deleteKeys(files, keys.result, drop)
      }
    }
    return read
  })
  fallback = next
  forget(drop)
}

export async function clearPackageCache() {
  cleared++
  const db = await open()
  if (db) await run(db, 'readwrite', files => {
    const current = files.get(epochKey)
    files.clear()
    current.onsuccess = () => files.put((current.result ?? 0) + 1, epochKey)
    return current
  })
  fallback = {}
  memory.clear()
  used = 0
}
