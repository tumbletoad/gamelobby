import type { Assets } from '../sdk/connect'
import { packageLimit } from '../sdk/catalog'
import { loadingLimitMs } from '../shared/protocol'
import { fileURL, playURL, type LaunchFiles, type Resource } from '../shared/package'
import { clearPackageCache as clearFiles, inventory, remember, removeObsolete, saved } from './storage'

/** One script per package, plus named files. No descriptor can select a host or URL. */
function validate(files: Resource[]) {
  if (!Array.isArray(files) || files[0]?.path !== '') throw new Error('Missing entry script')
  let total = 0
  const paths = new Set<string>()
  for (const { path, bytes, digest } of files) {
    if (typeof path !== 'string' || paths.has(path) || !Number.isSafeInteger(bytes) || bytes < 0 ||
        typeof digest !== 'string' || !/^[a-zA-Z0-9+/]{64}$/.test(digest)) throw new Error('Invalid package')
    paths.add(path)
    total += bytes
    if (total > packageLimit) throw new Error('Package exceeds 100 MB')
  }
}

const request = { mode: 'same-origin', redirect: 'error' } as const
let pruned = false

class IncompleteFile extends Error {}

// A brief network break during loading should not send the whole party back.
// Retry a dropped GET once. A rejected HTTP response or bad digest is final.
async function retryDrop<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  try { return await read() }
  catch (error) {
    signal.throwIfAborted()
    const network = error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError')
    if (!network && !(error instanceof IncompleteFile)) throw error
    await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, 750)
      signal.addEventListener('abort', cancel, { once: true })
    })
    signal.throwIfAborted()
    return read()
  }
}

async function matches(bytes: ArrayBuffer, file: Resource) {
  if (bytes.byteLength !== file.bytes) return false
  if (crypto.subtle) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-384', bytes))
    return btoa(String.fromCharCode(...hash)) === file.digest
  }
  // HTTP LAN links have no SubtleCrypto. Ask the browser to check this local
  // blob with native subresource integrity before we deliver it to the game.
  const url = URL.createObjectURL(new Blob([bytes]))
  try {
    const verified = await fetch(url, { integrity: 'sha384-' + file.digest })
    return verified.ok && (await verified.blob()).size === file.bytes
  } catch {
    return false
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function verified(file: Resource, signal: AbortSignal, progress: (n: number) => void) {
  signal.throwIfAborted()
  const cached = await saved(file)
  signal.throwIfAborted()
  if (cached && await matches(cached, file).catch(() => false)) {
    progress(file.bytes)
    return cached
  }
  const buffer = new Uint8Array(file.bytes)
  let reported = 0
  let canResume = false
  await retryDrop(signal, async () => {
    const offset = canResume && reported < file.bytes ? reported : 0
    const headers = offset ? { Range: 'bytes=' + offset + '-' } : undefined
    const response = await fetch(fileURL(file.digest), { ...request, signal, cache: 'no-store', headers })
    const partial = response.status === 206
    if (!response.body || (!partial && response.status !== 200)) throw new Error('Download failed')
    // A server can ignore Range and send the full file. Replace the old
    // prefix in that case, without counting its progress twice.
    const plain = !response.headers.has('content-encoding')
    if (partial && (!offset || !plain ||
        response.headers.get('content-range') !== `bytes ${offset}-${file.bytes - 1}/${file.bytes}`)) {
      void response.body.cancel().catch(() => {})
      throw new Error('Unexpected file range')
    }
    canResume = plain && response.headers.get('accept-ranges') === 'bytes'
    const reader = response.body.getReader()
    let written = partial ? offset : 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (written + value.byteLength > file.bytes) {
        void reader.cancel().catch(() => {})
        throw new Error('Oversized file')
      }
      buffer.set(value, written)
      written += value.byteLength
      if (written > reported) {
        progress(written - reported)
        reported = written
      }
    }
    // Firefox can finish a truncated gzip stream with done: true. We still
    // know how many decoded bytes a complete file must contain.
    if (written !== file.bytes) throw new IncompleteFile('Incomplete file')
  })
  if (!await matches(buffer.buffer, file)) throw new Error('File did not pass verification')
  if (!signal.aborted) await remember(file, buffer.buffer)
  return buffer.buffer
}

type Progress = (bytes: number) => void
type Name = { index: number; path: string }

// A launch can catch up with a download the player already started. Share the
// unfinished read, even on a connection too slow to finish a single large file.
function startRead(file: Resource) {
  const controller = new AbortController()
  const readers = new Set<Progress>()
  let received = 0
  const content = verified(file, controller.signal, bytes => {
    received += bytes
    for (const show of readers) show(bytes)
  })

  return function read(signal: AbortSignal, progress: Progress) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      function leave(cancelled = false) {
        signal.removeEventListener('abort', cancel)
        readers.delete(progress)
        if (!readers.size && pending.get(file.digest)?.read === read) {
          pending.delete(file.digest)
          if (cancelled) controller.abort()
        }
      }
      function cancel() {
        leave(true)
        reject(signal.reason)
      }
      readers.add(progress)
      signal.addEventListener('abort', cancel, { once: true })
      content.then(bytes => { leave(); resolve(bytes) }, error => { leave(); reject(error) })
      if (received) progress(received)
    })
  }
}

const pending = new Map<string, { bytes: number; read: ReturnType<typeof startRead> }>()

function sharedRead(file: Resource, signal: AbortSignal, progress: Progress) {
  signal.throwIfAborted()
  let active = pending.get(file.digest)
  if (!active) {
    active = { bytes: file.bytes, read: startRead(file) }
    pending.set(file.digest, active)
  }
  if (active.bytes !== file.bytes) throw new Error('Conflicting file lengths')
  return active.read(signal, progress)
}

/** Download in the lobby's cache partition. A sandbox gets a new opaque origin every round. */
async function transfer(groups: Resource[][], cancel: AbortSignal, onProgress?: (fraction: number) => void,
    collect?: (names: Name[], bytes: ArrayBuffer) => void) {
  const unique = new Map<string, { file: Resource; names: Name[] }>()
  for (const [index, group] of groups.entries()) {
    validate(group) // Enforce each package limit before counting repeated files once on the wire.
    for (const file of group) {
      let entry = unique.get(file.digest)
      if (!entry) {
        entry = { file, names: [] }
        unique.set(file.digest, entry)
      }
      if (entry.file.bytes !== file.bytes) throw new Error('Conflicting file lengths')
      entry.names.push({ index, path: file.path })
    }
  }
  const queue = [...unique.values()]
  const total = queue.reduce((bytes, { file }) => bytes + file.bytes, 0)
  if (!pruned) {
    pruned = true
    void removeObsolete().catch(() => { /* Storage is optional. */ })
  }
  let received = 0
  let percent = 0
  function progress(bytes: number) {
    received += bytes
    const next = Math.floor(received * 100 / total)
    if (next > percent && next < 100) {
      percent = next
      onProgress?.(percent / 100)
    }
  }

  const stop = new AbortController()
  const signal = AbortSignal.any([cancel, stop.signal])
  let cursor = 0
  async function load() {
    while (cursor < queue.length) {
      const { names, file } = queue[cursor++]
      const bytes = await sharedRead(file, signal, progress)
      signal.throwIfAborted()
      collect?.(names, bytes)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(queue.length, 6) }, load))
    signal.throwIfAborted()
    onProgress?.(1)
  } finally {
    stop.abort()
  }
}

let saving: { gameId: string; controller: AbortController } | undefined

export async function download({ gameId, mapId }: { gameId: string; mapId: string }, signal: AbortSignal,
    onProgress?: (fraction: number) => void) {
  // Only another game yields its connection. A matching save can finish even if the party backs out.
  if (saving && saving.gameId !== gameId) saving.controller.abort()
  const route = playURL(gameId, mapId)
  const files: LaunchFiles = await retryDrop(signal, async () => {
    const descriptor = await fetch(route + 'package.json', { ...request, signal, cache: 'no-store' })
    if (!descriptor.ok) throw new Error('Game package not found')
    return descriptor.json()
  })
  const assets: Assets = { core: new Map(), map: new Map() }
  const scripts: string[] = []
  await transfer([files.core, files.map], signal, onProgress, (names, bytes) => {
    let asset: Blob | undefined
    for (const { index, path } of names) {
      if (path) assets[index ? 'map' : 'core'].set(path, asset ??= new Blob([bytes]))
      else scripts[index] = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    }
  })
  if (!scripts[0] || !scripts[1]) throw new Error('Empty game script')
  return { scripts, assets }
}

// The settings page needs a small inventory of current cores, never a map choice or any game code.
async function coreFiles(signal: AbortSignal): Promise<Record<string, Resource[]>> {
  const response = await fetch('/cores.json', { ...request, signal, cache: 'no-store' })
  if (!response.ok) throw new Error('Game list unavailable')
  const cores = await response.json()
  if (!cores || typeof cores !== 'object' || Array.isArray(cores)) throw new Error('Invalid game list')
  for (const files of Object.values(cores)) validate(files as Resource[])
  return cores
}

export async function saveCore(gameId: string, cancel: AbortSignal, onProgress?: (fraction: number) => void) {
  saving?.controller.abort()
  const controller = new AbortController()
  saving = { gameId, controller }
  const signal = AbortSignal.any([controller.signal, cancel, AbortSignal.timeout(loadingLimitMs)])
  try {
    const cores = await coreFiles(signal)
    if (!Object.hasOwn(cores, gameId)) throw new Error('Unknown game')
    await transfer([cores[gameId]], signal, onProgress)
    if (!cores[gameId].every((await inventory()).has)) throw new Error('Could not retain all files')
    signal.throwIfAborted()
  } finally {
    controller.abort()
    if (saving?.controller === controller) saving = undefined
  }
}

export async function packageStorage() {
  const { bytes, persistent, has } = await inventory()
  const cores: string[] = []
  if (bytes) {
    // A missing index tells us nothing about whether a recent download is complete.
    const current = await coreFiles(AbortSignal.timeout(5000)).catch(() => null)
    if (!current) return { bytes, persistent, cores: null }
    for (const [id, files] of Object.entries(current)) if (files.every(has)) cores.push(id)
  }
  return { bytes, persistent, cores }
}

export async function clearPackageCache() {
  saving?.controller.abort()
  await clearFiles()
}
