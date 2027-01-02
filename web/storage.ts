import { groupFiles, type Resource } from '../shared/package'
import { digests, installs, legacyMaps, summarize, unreferenced, validLibrary, type Installs } from './package-index'
import { fileIndexDigest } from './release'

const name = 'gamelobby-packages-v2'
const store = 'files'
let opening: Promise<IDBDatabase | null> | undefined

function open(): Promise<IDBDatabase | null> {
  if (!opening) opening = new Promise<IDBDatabase | null>((resolve, reject) => {
    // Older lobbies treat larger installations as invalid and prune them.
    // Keep their files readable here, but stop them reopening the new format.
    const request = indexedDB.open(name, 2)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store)
    }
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

// Some WebKit contexts reject Blob values, and a single large ArrayBuffer can
// exceed the browser's record size. Keep the original key for the first block
// and old whole files. All continuations share its transaction and digest.
const key = ({ digest, bytes }: Resource) => [digest, bytes]
const blockBytes = 16 * 1024 * 1024

function putFile(files: IDBObjectStore, file: Resource, bytes: ArrayBuffer) {
  const first = key(file)
  if (bytes.byteLength <= blockBytes) return files.put(bytes, first)
  // Schedule the next block only once the previous copy has left the renderer.
  function write(offset: number) {
    const end = Math.min(offset + blockBytes, bytes.byteLength)
    const request = files.put(bytes.slice(offset, end), offset ? [...first, offset] : first)
    if (end < bytes.byteLength) request.onsuccess = () => write(end)
  }
  write(0)
}

// If the browser denies a disk write, retain recent files in a bounded RAM
// cache. This budget does not apply to persistent storage or the live match.
const fallbackMemoryBytes = 200_000_000
const memory = new Map<string, ArrayBuffer>()
let used = 0
/** A partial transfer can displace a complete map before it finishes or gets cancelled. */
export let memoryEvictions = 0

const indexKey = 'games'
const ownerKey = 'installs'
let cleared = 0
let fallback: Installs = {}
let diskClaims = 0

// A descriptor can arrive without its release index. Reserve that generation
// for its downloads, but keep trying to fetch the verified index.
function stale(index?: { digest?: string; pending?: string }, owners?: unknown) {
  const release = index?.digest || index?.pending
  // Pre-generation records with no index cannot safely be overwritten
  // until migration accounts for their old digests.
  return release ? release !== fileIndexDigest : !!owners && !!fileIndexDigest
}

// A selection can finish while an IndexedDB transaction commits. Always
// check the live memory owners before evicting any of their shared files.
function forget(candidates: string[], retained: Installs = {}, protectLegacy?: (drop: Set<string>) => void) {
  if (!memory.size || !candidates.length) return
  const drop = unreferenced(candidates, fallback, retained)
  protectLegacy?.(drop)
  for (const hash of drop) {
    used -= memory.get(hash)?.byteLength ?? 0
    memory.delete(hash)
  }
}

// Quota can leave the owner on disk and the bytes in this tab. A successful
// snapshot can reveal a removal in another tab, unless a newer claim won.
function reconcile(version: number, owned: Installs, protectLegacy: (drop: Set<string>) => void,
    disk?: Map<string, number>) {
  if (version !== diskClaims) return
  forget([...memory.keys()], owned, protectLegacy)
  // Only a live fallback needs a second copy of bytes already on disk.
  if (disk) {
    const redundant = []
    for (const [hash, data] of memory) if (disk.get(hash) === data.byteLength) redundant.push(hash)
    forget(redundant)
  }
}

function deleteKeys(files: IDBObjectStore, keys: IDBValidKey[], hashes: Set<string>) {
  for (const pair of keys) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && hashes.has(pair[0])) files.delete(pair)
  }
}

// Older releases recorded all game digests, without map boundaries.
function legacy(index: { games?: unknown; legacy?: unknown } | undefined) {
  const value = index?.games
  const games: Record<string, string[]> = Object.fromEntries(Object.entries(value ?? {}).filter(([game, files]) =>
    /^[a-z][a-z0-9-]{0,47}$/.test(game) && Array.isArray(files) &&
    files.every(hash => typeof hash === 'string' && /^[a-zA-Z0-9+/]{64}$/.test(hash))))
  const migrate = new Set<string>(Array.isArray(index?.legacy) ? index.legacy : Object.keys(games))
  // Only unresolved legacy games need the entire file list protected.
  // For migrated games the selected groups determine ownership.
  function protectLegacy(candidates: Set<string>) {
    for (const id of migrate) {
      if (Object.hasOwn(games, id)) for (const digest of games[id]) candidates.delete(digest)
    }
  }
  return { games, migrate, protectLegacy }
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

  const version = diskClaims
  let removed = new Set<string>()
  await run(db, 'readwrite', files => {
    const read = files.get(indexKey)
    const selections = files.get(ownerKey)
    const keys = files.getAllKeys()
    keys.onsuccess = () => {
      if (read.result?.digest !== seen?.digest ||
          (read.result?.pending !== seen?.pending && stale(read.result))) return
      const { games, migrate, protectLegacy } = legacy(read.result)
      const owned = installs(selections.result)
      const obsolete = new Set(Object.values(games).flat())
      const held = diskSizes(keys.result)
      // Old indexes include every game in a release. Infer ownership from held
      // files only once, including for libraries that return on a later visit.
      for (const [game, groups] of Object.entries(current)) {
        const previous = Object.hasOwn(owned, game) ? owned[game] : undefined
        const upgrade = migrate.delete(game)
        if (previous || upgrade) {
          // A download can have recorded its own descriptor without ever
          // receiving that release's complete index.
          if (previous) for (const hash of digests(previous.groups)) obsolete.add(hash)
          const inferred = upgrade ? legacyMaps(groups, held) : undefined
          const selected = Object.entries(groups).filter(([map]) => !map ||
            (previous && Object.hasOwn(previous.groups, map)) || inferred?.has(map))
          const updated = { groups: Object.fromEntries(selected) }
          if (previous || digests(updated.groups).some(hash => held.has(hash))) owned[game] = updated
        }
        games[game] = digests(groups)
      }
      protectLegacy(obsolete)
      files.put({ digest: fileIndexDigest, games, legacy: [...migrate] }, indexKey)
      files.put(owned, ownerKey)
      // Only durable owners can keep a file on disk after this tab closes.
      removed = unreferenced([...obsolete], owned)
      // Revoke outstanding descriptors and asset writes from other releases.
      // A later rollback to the same digest must start with a fresh token.
      for (const key of keys.result) {
        if (typeof key === 'string' && key.startsWith('write/') && !key.endsWith('/' + fileIndexDigest)) files.delete(key)
      }
      deleteKeys(files, keys.result, removed)
    }
    return read
  })
  if (version === diskClaims) forget([...removed])
}

// A core or map keeps one token until removal. Take it before requesting
// the descriptor. Deleting the token invalidates even a writer in another tab.
const local = new Map<string, symbol>()
const scope = (game: string, map?: string) => 'write/' + game + '/' + (map === undefined ? '' : map + '/')
export type CacheWrite = { game: string; map?: string; key: string; local: symbol; token?: string; stale?: boolean }

export async function beginWrite(game: string, map?: string): Promise<CacheWrite> {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(game) || (map !== undefined && !/^[a-z][a-z0-9-]{0,47}$/.test(map))) {
    throw new Error('Invalid package ID')
  }
  const key = scope(game, map ?? '') + fileIndexDigest
  const generation = local.get(key) ?? Symbol()
  local.set(key, generation)
  const write: CacheWrite = { game, map, key, local: generation }
  const db = await open()
  if (db) await run(db, 'readwrite', files => {
    const release = files.get(indexKey)
    const read = files.get(key)
    read.onsuccess = () => {
      write.stale = stale(release.result)
      if (typeof read.result === 'string') write.token = read.result
      else {
        write.token = crypto.getRandomValues(new Uint32Array(4)).join('-')
        files.put(write.token, key)
      }
    }
    return read
  }).catch(() => { write.token = undefined })
  return write
}

// Record the selection before its first asset. An interrupted download can
// then be measured or removed without requesting the descriptor again.
export async function claim(write: CacheWrite, groups: Resource[][], signal: AbortSignal) {
  const { game, map } = write
  function add(owned: Installs) {
    if (!Object.hasOwn(owned, game)) owned[game] = { groups: {} }
    const entry = owned[game]
    entry.groups[''] = groupFiles(groups[0])
    if (map !== undefined) entry.groups[map] = groupFiles(groups[1])
  }
  const db = await open()
  signal.throwIfAborted()
  if (local.get(write.key) !== write.local) return false
  if (db && write.token) {
    let memoryOnly = false
    const stored = await run(db, 'readwrite', files => {
      const release = files.get(indexKey)
      const current = files.get(write.key)
      const read = files.get(ownerKey)
      read.onsuccess = () => {
        if (signal.aborted || current.result !== write.token) return
        // A host can change while a tab is open. If we could not verify its
        // replacement index, keep this selection only in this tab.
        memoryOnly = stale(release.result, read.result)
        if (memoryOnly) return
        if (!release.result && fileIndexDigest) files.put({ pending: fileIndexDigest }, indexKey)
        const owned = installs(read.result)
        add(owned)
        files.put(owned, ownerKey)
      }
      return current
    }).then(token => token === write.token, () => null)
    if (stored !== null && !memoryOnly) {
      if (stored && !signal.aborted) {
        diskClaims++
        // Only this selection was saved. Sibling maps may have been removed
        // on disk by another tab while writes were blocked here.
        if (Object.hasOwn(fallback, game)) {
          const { groups } = fallback[game]
          if (map !== undefined) delete groups[map]
          if (!Object.keys(groups).some(Boolean)) delete fallback[game]
        }
      }
      return stored
    }
  }
  signal.throwIfAborted()
  if (local.get(write.key) !== write.local) return false
  write.token = undefined
  const previous = Object.hasOwn(fallback, game) ? digests(fallback[game].groups) : []
  add(fallback)
  forget(previous)
  return true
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
  let result: ArrayBuffer | undefined
  const first = key(file)
  return run(db, 'readonly', files => {
    const read = files.get(first)
    read.onsuccess = () => {
      const start = read.result
      if (!(start instanceof ArrayBuffer)) return
      if (start.byteLength === file.bytes) { result = start; return }
      if (start.byteLength !== blockBytes || file.bytes <= blockBytes) return
      const joined = new Uint8Array(file.bytes)
      joined.set(new Uint8Array(start))
      function next(offset: number) {
        const part = files.get([...first, offset])
        part.onsuccess = () => {
          const bytes = part.result
          if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== Math.min(blockBytes, file.bytes - offset)) return
          joined.set(new Uint8Array(bytes), offset)
          if (offset + bytes.byteLength === file.bytes) result = joined.buffer
          else next(offset + bytes.byteLength)
        }
      }
      next(blockBytes)
    }
    return read
  }).then(() => result, () => undefined)
}

export async function remember(file: Resource, bytes: ArrayBuffer, write: CacheWrite, signal?: AbortSignal) {
  if (!write.token && memory.get(file.digest) === bytes) return
  const db = write.token && await open()
  if (signal?.aborted) return
  if (db && write.token) {
    // A removal in another tab can finish while this file is on the wire.
    // Recheck ownership only when a removal actually intervened.
    const written = await run(db, 'readwrite', files => {
      const current = files.get(write.key)
      current.onsuccess = () => {
        if (current.result === write.token && local.get(write.key) === write.local) putFile(files, file, bytes)
        else {
          const read = files.get(ownerKey)
          read.onsuccess = () => {
            if (!unreferenced([file.digest], installs(read.result)).size) putFile(files, file, bytes)
          }
        }
      }
      return current
    }).then(() => true, () => false)
    if (written || signal?.aborted) return
  }
  if (bytes.byteLength > fallbackMemoryBytes) return
  if (local.get(write.key) !== write.local && unreferenced([file.digest], fallback).size) return
  used -= memory.get(file.digest)?.byteLength ?? 0
  memory.set(file.digest, bytes)
  used += bytes.byteLength
  for (const [hash, entry] of memory) {
    if (used <= fallbackMemoryBytes) break
    memory.delete(hash)
    memoryEvictions++
    used -= entry.byteLength
  }
}

function diskSizes(keys: IDBValidKey[]) {
  const sizes = new Map<string, number>()
  for (const pair of keys) {
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'number' &&
        Number.isSafeInteger(pair[1]) && pair[1] > 0) sizes.set(pair[0], pair[1])
  }
  return sizes
}

async function snapshot(detailed: boolean) {
  const db = await open()
  const version = diskClaims
  let release: IDBRequest | undefined, read: IDBRequest | undefined
  const keys = db && await run(db, 'readonly', files => {
    if (detailed || memory.size) {
      release = files.get(indexKey)
      read = files.get(ownerKey)
    }
    return files.getAllKeys()
  }).catch(() => null)
  const owned = keys ? installs(read?.result) : {}
  const sizes = diskSizes(keys ?? [])
  if (keys && release && memory.size) reconcile(version, owned, legacy(release.result).protectLegacy, sizes)
  // A fallback may keep a protective copy of a file already on disk.
  let persistent = !!keys
  for (const [digest, data] of memory) {
    if (sizes.get(digest) === data.byteLength) continue
    persistent = false
    sizes.set(digest, data.byteLength)
  }
  return { sizes, persistent, owned, outdated: !!keys && stale(release?.result, read?.result) }
}

export async function inventory() {
  const { sizes, persistent } = await snapshot(false)
  const bytes = Array.from(sizes.values()).reduce((a, b) => a + b, 0)
  return { bytes, persistent, has: (file: Resource) => sizes.get(file.digest) === file.bytes }
}

export async function packageInventory() {
  const { sizes, owned, outdated } = await snapshot(true)
  return summarize(owned, fallback, sizes, outdated)
}

export async function removePackage(game: string, map?: string) {
  function remove(owned: Installs): string[] {
    if (!Object.hasOwn(owned, game)) return []
    const { groups } = owned[game]
    if (map === undefined) {
      delete owned[game]
      return digests(groups)
    }
    if (!map || !Object.hasOwn(groups, map)) return []
    const hashes = groups[map].map(([digest]) => digest)
    delete groups[map]
    return hashes
  }
  const db = await open()
  let retained: Installs = {}
  const version = diskClaims
  let protect: ((drop: Set<string>) => void) | undefined
  const prefix = scope(game, map)
  const matches = (key: string) => key.startsWith(prefix)
  if (db) {
    // When writes are blocked, verify in a fresh snapshot that only the
    // memory cache needs changing. Shared files on disk can stay in place.
    let needsWrite = false
    let missingIndex = false
    const update = (mode: IDBTransactionMode) => run(db, mode, files => {
      const index = files.get(indexKey)
      const read = files.get(ownerKey)
      const keys = files.getAllKeys()
      keys.onsuccess = () => {
        retained = installs(read.result)
        const diskFiles = remove(retained)
        const { games, migrate, protectLegacy } = legacy(index.result)
        protect = protectLegacy
        const pending = migrate.has(game) && Object.hasOwn(games, game)
        // The release index may still be offline. A legacy list identifies
        // a whole game, but cannot distinguish a map from its shared core.
        if (pending && map !== undefined) { missingIndex = true; return }
        const prior = pending ? games[game] : []
        if (pending) {
          migrate.delete(game)
          delete games[game]
        }
        const drop = unreferenced([...diskFiles, ...prior], retained)
        protectLegacy(drop)
        const deleted = keys.result.filter(key => typeof key === 'string' ? matches(key) :
          Array.isArray(key) && typeof key[0] === 'string' && drop.has(key[0]))
        needsWrite = pending || diskFiles.length > 0 || deleted.length > 0
        if (mode === 'readonly') return
        if (pending) files.put({ digest: index.result.digest, games, legacy: [...migrate] }, indexKey)
        if (diskFiles.length) files.put(retained, ownerKey)
        for (const key of deleted) files.delete(key)
      }
      return keys
    })
    try { await update('readwrite') }
    catch (error) {
      await update('readonly')
      if (needsWrite) throw error
    }
    if (missingIndex) throw new Error('Package index unavailable')
  }
  for (const key of local.keys()) if (matches(key)) local.delete(key)
  // Apply just this removal to the live owners after the transaction succeeds.
  const removed = remove(fallback)
  if (protect) reconcile(version, retained, protect)
  else forget(removed)
}

export async function clearPackageCache() {
  cleared++
  const db = await open()
  if (db) {
    try { await run(db, 'readwrite', files => files.clear()) }
    catch (error) {
      if ((await run(db, 'readonly', files => files.count())) > 0) throw error
    }
  }
  local.clear()
  fallback = {}
  memory.clear()
  used = 0
}
