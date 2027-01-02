import type { Assets } from '../sdk/connect'
import { loadingIdleMs } from '../shared/protocol'
import { fileURL, playURL, preloadHeader, validPreloadRate, type LaunchFiles, type Resource } from '../shared/package'
import { fileIndexDigest } from './release'
import { beginWrite, claim, clearPackageCache as clearFiles, inventory, packageInventory as list,
  remember, removeObsolete, removePackage as remove, saved, type CacheWrite } from './storage'

/** The host supplied bytes that cannot be used as described. */
export class VerificationError extends Error {}

/** One script per package, plus named files. No descriptor can select a host or URL. */
function validate(files: Resource[]) {
  if (!Array.isArray(files) || files[0]?.path !== '' || !files[0].bytes) throw new VerificationError('Missing entry script')
  let total = 0
  const paths = new Set<string>()
  for (const file of files) {
    if (!file) throw new VerificationError('Invalid package')
    const { path, bytes, digest } = file
    if (typeof path !== 'string' || paths.has(path) || !Number.isSafeInteger(bytes) || bytes < 0 ||
        typeof digest !== 'string' || !/^[a-zA-Z0-9+/]{64}$/.test(digest)) throw new VerificationError('Invalid package')
    paths.add(path)
    total += bytes
    if (!Number.isSafeInteger(total)) throw new VerificationError('Invalid package size')
  }
}

const request = { mode: 'same-origin', redirect: 'error' } as const
let pruning: Promise<void> | undefined

function refresh() {
  if (pruning) return pruning
  const pending = removeObsolete().catch(() => { /* Keep local bytes available offline. */ })
  pruning = pending
  void pending.then(() => { if (pruning === pending) pruning = undefined })
  return pending
}

class IncompleteFile extends Error {}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function readBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, receive: (chunk: Uint8Array) => void) {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return
      if (value.byteLength) receive(value)
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

async function fetchBody(url: string, rate: number | undefined, signal: AbortSignal,
    receive: (chunk: Uint8Array) => void, check?: (response: Response) => void, offset = 0) {
  // Budget another KiB per paced request for overhead, even across tiny files.
  if (rate) await wait(Math.ceil(1000 / rate), signal)
  signal.throwIfAborted()
  // An unpaced request can queue behind a save in this tab or another.
  // Allow the lobby's idle window for headers, then bound stalls in the body.
  const idle = new AbortController()
  const attempt = AbortSignal.any([signal, idle.signal])
  const deadline = (ms = 30_000) => setTimeout(() => idle.abort(new IncompleteFile(rate ? 'Preload timed out' : 'Download timed out')), ms)
  let timer = deadline(rate ? 30_000 : loadingIdleMs)
  try {
    const headers: HeadersInit | undefined = rate ? { [preloadHeader]: String(rate) } :
      offset ? { Range: 'bytes=' + offset + '-' } : undefined
    const response = await fetch(url, { ...request, signal: attempt, cache: 'no-store', headers,
      ...(rate && { priority: 'low' }) })
    if (!rate) {
      clearTimeout(timer)
      timer = deadline()
    }
    try {
      attempt.throwIfAborted()
      if (rate) {
        if (response.status !== 200) throw new Error('Preload failed (HTTP ' + response.status + ')')
        if (response.headers.get(preloadHeader) !== String(rate)) throw new VerificationError('Host did not confirm the preload rate')
      } else if (response.status !== 200) {
        if (response.status !== 206) throw new Error('Download failed (HTTP ' + response.status + ')')
        if (!offset) throw new VerificationError('Unexpected file range')
      }
      if (!response.body) throw new IncompleteFile('Missing response body')
      check?.(response)
    } catch (error) {
      void response.body?.cancel().catch(() => {})
      throw error
    }
    await readBody(response.body, attempt, chunk => {
      clearTimeout(timer)
      timer = deadline()
      receive(chunk)
    })
  } catch (error) {
    signal.throwIfAborted()
    idle.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// A brief network break during loading should not send the whole party back.
// Retry a dropped GET once. A rejected HTTP response or bad digest is final.
async function retryDrop<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  try { return await read() }
  catch (error) {
    signal.throwIfAborted()
    const network = error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError')
    if (!network && !(error instanceof IncompleteFile)) throw error
    await wait(750, signal)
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

async function verified(file: Resource, signal: AbortSignal, progress: (n: number) => void, write: CacheWrite, rate?: number) {
  signal.throwIfAborted()
  // An empty sidecar needs no request or cache entry. Its digest still has to match.
  const cached = file.bytes ? await saved(file) : new ArrayBuffer(0)
  signal.throwIfAborted()
  if (cached) {
    const valid = await matches(cached, file).catch(() => false)
    signal.throwIfAborted()
    if (valid) {
      progress(file.bytes)
      return cached
    }
  }
  if (!file.bytes) throw new VerificationError('File did not pass verification')
  // A descriptor is not proof of the file's length. Reserve more space only
  // as bytes actually arrive, and keep the prefix for a range retry.
  let buffer = new Uint8Array(Math.min(file.bytes, 64 * 1024))
  let reported = 0
  let canResume = false
  await retryDrop(signal, async () => {
    const offset = canResume && reported < file.bytes ? reported : 0
    const url = fileURL(file.digest)
    let written = 0
    function append(value: Uint8Array) {
      const end = written + value.byteLength
      if (end > file.bytes) throw new VerificationError('Oversized file')
      if (end > buffer.length) {
        const next = new Uint8Array(Math.min(file.bytes, Math.max(buffer.length * 2, end)))
        next.set(buffer.subarray(0, written))
        buffer = next
      }
      buffer.set(value, written)
      written += value.byteLength
      if (written > reported) {
        progress(written - reported)
        reported = written
      }
    }
    await fetchBody(url, rate, signal, append, response => {
      const partial = response.status === 206
      // A server can ignore Range and send the full file. Replace the old
      // prefix in that case, without counting its progress twice.
      const plain = !response.headers.has('content-encoding')
      if (partial && (!offset || !plain ||
          response.headers.get('content-range') !== `bytes ${offset}-${file.bytes - 1}/${file.bytes}`)) {
        throw new VerificationError('Unexpected file range')
      }
      canResume = !rate && plain && response.headers.get('accept-ranges') === 'bytes'
      written = partial ? offset : 0
    }, offset)
    // Firefox can finish a truncated gzip stream with done: true. We still
    // know how many decoded bytes a complete file must contain.
    if (written !== file.bytes) throw new IncompleteFile('Incomplete file')
  })
  signal.throwIfAborted()
  if (!await matches(buffer.buffer, file)) throw new VerificationError('File did not pass verification')
  if (!signal.aborted) await remember(file, buffer.buffer, write, signal)
  return buffer.buffer
}

type Progress = (bytes: number) => void
type Name = { index: number; path: string }

// A launch can catch up with a download the player already started. Share the
// unfinished read, even on a connection too slow to finish a single large file.
function startRead(file: Resource, write: CacheWrite) {
  const controller = new AbortController()
  const readers = new Set<Progress>()
  let received = 0
  const content = verified(file, controller.signal, bytes => {
    received += bytes
    for (const show of readers) show(bytes)
  }, write)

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

function sharedRead(file: Resource, signal: AbortSignal, progress: Progress, write: CacheWrite) {
  signal.throwIfAborted()
  let active = pending.get(file.digest)
  if (!active) {
    active = { bytes: file.bytes, read: startRead(file, write) }
    pending.set(file.digest, active)
  }
  if (active.bytes !== file.bytes) throw new VerificationError('Conflicting file lengths')
  return active.read(signal, progress)
}

// Use the very same file list to measure space, report progress and prepare a launch.
function filesToRead(groups: Resource[][]) {
  const unique = new Map<string, { file: Resource; names: Name[]; later: boolean }>()
  let total = 0
  for (const [index, group] of groups.entries()) {
    validate(group)
    for (const file of group) {
      let entry = unique.get(file.digest)
      if (!entry) {
        total += file.bytes
        if (!Number.isSafeInteger(total)) throw new VerificationError('Invalid download size')
        entry = { file, names: [], later: true }
        unique.set(file.digest, entry)
      }
      if (entry.file.bytes !== file.bytes) throw new VerificationError('Conflicting file lengths')
      // One early use takes priority over all later aliases, including in the other package.
      if (!file.path || file.later !== true) entry.later = false
      entry.names.push({ index, path: file.path })
    }
  }
  return [...unique.values()]
}

// Received bytes show activity even when the displayed percent has not changed.
// Only onProgress(1) signals that the entire selection passed verification.
type Received = (received: number, total: number) => void

/** Download in the lobby's cache partition. A sandbox gets a new opaque origin every round. */
async function transfer({ write, groups, rate }: { write: CacheWrite; groups: Resource[][]; rate?: number },
    cancel: AbortSignal, onProgress?: (fraction: number) => void,
    collect?: (names: Name[], bytes: ArrayBuffer) => void, prepare?: () => void, onReceived?: Received) {
  const queue = filesToRead(groups)
  let needed = queue.filter(entry => !entry.later).length
  if (needed < queue.length) {
    // Start the large transfers first to keep the connections busy.
    queue.sort((a, b) => Number(a.later) - Number(b.later) || b.file.bytes - a.file.bytes)
  } else prepare = undefined
  const total = queue.reduce((bytes, { file }) => bytes + file.bytes, 0)
  // A launch still needs the bytes even when removal revoked its cache write.
  const claimed = await claim(write, groups, cancel)
  if (!claimed && !collect) throw new DOMException('Download removed', 'AbortError')
  let received = 0
  let percent = 0
  function progress(bytes: number) {
    if (cancel.aborted || !bytes) return
    received += bytes
    onReceived?.(received, total)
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
      const { names, file, later } = queue[cursor++]
      // Foreground readers must never join a throttled request.
      const bytes = rate ? await verified(file, signal, progress, write, rate)
        : await sharedRead(file, signal, progress, write)
      // A fallback reader cannot rely on another selection's disk copy,
      // even on a cache hit or when a different reader started the transfer.
      if (claimed && !write.token && file.bytes) await remember(file, bytes, write, signal)
      signal.throwIfAborted()
      collect?.(names, bytes)
      if (!later && --needed === 0) prepare?.()
    }
  }
  try {
    // Leave a connection for the launch descriptor on six-connection HTTP/1.1
    // hosts. Large assets need extra room for verification and decoding too.
    const parallel = rate ? 1 : queue.some(({ file }) => file.bytes > 32 * 1024 * 1024) ? 2 : 5
    await Promise.all(Array.from({ length: Math.min(queue.length, parallel) }, load))
    signal.throwIfAborted()
    if (!rate) onProgress?.(1)
  } finally {
    stop.abort()
  }
}

type Selection = { gameId: string; mapId: string }
type Save = { gameId: string; mapId?: string; controller: AbortController; core?: Resource[]; rate?: number }
let saving: Save | undefined
let launches = 0

// When a party changes maps, the old map must stop now. Keep readers on the
// common core until the replacement reaches those files, even in a later batch.
// These readers never start requests, hold bytes or report progress themselves.
function replaceSave(gameId: string, signal: AbortSignal) {
  const prior = saving
  const core = prior?.gameId === gameId && !prior.rate ? prior.core : undefined
  const hold = new AbortController()
  if (core) {
    const until = AbortSignal.any([signal, hold.signal])
    for (const file of core) {
      const current = pending.get(file.digest)
      if (current) void current.read(until, () => {}).catch(() => {})
    }
  }
  prior?.controller.abort()
  return { core, release: () => hold.abort() }
}

function checkRelease(response: Response) {
  if (fileIndexDigest && response.headers.get('GameLobby-Files') !== fileIndexDigest) {
    throw new VerificationError('Game files changed. Reload the lobby.')
  }
}

async function readIndex(url: string, signal: AbortSignal, rate?: number) {
  const decoder = new TextDecoder()
  let text = ''
  await fetchBody(url, rate, signal, chunk => { text += decoder.decode(chunk, { stream: true }) }, checkRelease)
  return JSON.parse(text + decoder.decode())
}

async function launchFiles({ gameId, mapId }: Selection, signal: AbortSignal, rate?: number) {
  const route = playURL(gameId, mapId)
  const files: LaunchFiles = await retryDrop(signal, async () => {
    const url = route + 'package.json'
    try {
      return await readIndex(url, signal, rate)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof SyntaxError) throw new VerificationError('Invalid file list')
      throw error
    }
  })
  if (!files) throw new VerificationError('Invalid file list')
  return [files.core, files.map]
}

type Preparation = (scripts: string[], assets: Assets) => void

async function selectionFiles({ gameId, mapId }: Pick<Save, 'gameId' | 'mapId'>, signal: AbortSignal, rate?: number) {
  const write = await beginWrite(gameId, mapId)
  signal.throwIfAborted()
  // Start migration alongside the descriptor request. A delayed response
  // must not start a second migration back to this tab's old release.
  // A preload never starts an unpaced index fetch. A stale release can
  // still keep its verified selection in memory until the next refresh.
  const ready = rate ? undefined : refresh()
  const groups = mapId === undefined
    ? await coreOnly(gameId, signal)
    : await launchFiles({ gameId, mapId }, signal, rate)
  if (write.stale) await ready
  signal.throwIfAborted()
  return { write, groups, rate }
}

export async function download(selection: Selection, signal: AbortSignal, onProgress?: (fraction: number) => void,
    open?: Preparation, onReceived?: Received) {
  // A core save can serve any map in this game. A party save serves exactly one.
  signal.throwIfAborted()
  const replace = saving && (saving.rate || saving.gameId !== selection.gameId ||
    (saving.mapId !== undefined && saving.mapId !== selection.mapId))
  const previous = replace && replaceSave(selection.gameId, signal)
  launches++
  try {
    return await prepare(selection, signal, onProgress, open, onReceived)
  } finally {
    launches--
    if (previous) previous.release()
  }
}

async function prepare(selection: Selection, signal: AbortSignal, onProgress?: (fraction: number) => void,
    open?: Preparation, onReceived?: Received) {
  const selectionData = await selectionFiles(selection, signal)
  const assets: Assets = { core: new Map(), map: new Map() }
  const scripts: string[] = []
  // A slow frame gets the complete set on its first message. For an early
  // handshake, also keep the new handles that can arrive after it opens.
  let extra: Assets | undefined
  await transfer(selectionData, signal, onProgress, (names, bytes) => {
    let asset: Blob | undefined
    for (const { index, path } of names) {
      if (!path) {
        try { scripts[index] = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { throw new VerificationError('Invalid game script') }
        if (!scripts[index]) throw new VerificationError('Empty game script')
      } else {
        const pkg = index ? 'map' : 'core'
        asset ??= new Blob([bytes])
        assets[pkg].set(path, asset)
        extra?.[pkg].set(path, asset)
      }
    }
  }, open && (() => {
    extra = { core: new Map(), map: new Map() }
    open(scripts, assets)
  }), onReceived)
  return { scripts, assets, extra }
}

// The settings page needs a small inventory of current cores, never a map choice or any game code.
async function coreFiles(signal: AbortSignal): Promise<Record<string, Resource[]>> {
  const cores = await readIndex('/cores.json', signal)
  if (!cores || typeof cores !== 'object' || Array.isArray(cores)) throw new Error('Invalid game list')
  for (const files of Object.values(cores)) validate(files as Resource[])
  return cores
}

async function coreOnly(gameId: string, signal: AbortSignal) {
  const cores = await coreFiles(signal)
  if (!Object.hasOwn(cores, gameId)) throw new Error('Unknown game')
  return [cores[gameId]]
}

/** Preferences saves a core. A party also saves its chosen map, without running either script. */
export async function saveCore(gameId: string, cancel: AbortSignal, onProgress?: (fraction: number) => void,
    mapId?: string) {
  return save({ gameId, mapId, controller: new AbortController() }, cancel, onProgress)
}

/** Optionally save the next selection during play. Foreground transfers always win. */
export async function preload({ gameId, mapId }: Selection, kibPerSecond: number, signal: AbortSignal,
    onProgress?: (fraction: number) => void): Promise<void> {
  if (!validPreloadRate(kibPerSecond)) throw new RangeError('Expected an integer rate of 32 to 2048 KiB/s')
  if (typeof gameId !== 'string' || typeof mapId !== 'string') throw new Error('Expected a game and map')
  signal.throwIfAborted()
  if (launches || (saving && !saving.rate)) throw new DOMException('Foreground transfer active', 'AbortError')
  return save({ gameId, mapId, controller: new AbortController(), rate: kibPerSecond }, signal, onProgress)
}

async function save(current: Save, cancel: AbortSignal, onProgress?: (fraction: number) => void) {
  cancel.throwIfAborted()
  const { controller, gameId, rate } = current
  const signal = AbortSignal.any([controller.signal, cancel])
  const previous = replaceSave(gameId, signal)
  current.core = previous.core
  saving = current
  try {
    const selection = await selectionFiles(current, signal, rate)
    validate(selection.groups[0])
    current.core = selection.groups[0]
    await transfer(selection, signal, onProgress)
    const { has } = await inventory()
    signal.throwIfAborted()
    if (!selection.groups.every(files => files.every(file => !file.bytes || has(file)))) throw new Error('Could not retain all files')
    if (rate) onProgress?.(1)
  } finally {
    controller.abort()
    if (saving === current) saving = undefined
  }
}

/** A missing index gives no answer. Zero remaining means we hold every file for this choice. */
export async function packageStorage(selection?: Selection) {
  const { bytes, persistent, has } = await inventory()
  const signal = AbortSignal.timeout(5000)
  const [cores, remaining] = await Promise.all([
    bytes ? coreFiles(signal).then(current => {
      return Object.keys(current).filter(id => current[id].every(file => !file.bytes || has(file)))
    }).catch(() => null) : [],
    selection ? launchFiles(selection, signal).then(groups => {
      return filesToRead(groups).reduce((sum, { file }) => sum + (has(file) ? 0 : file.bytes), 0)
    }).catch(() => null) : null
  ])
  return { bytes, persistent, cores, remaining }
}

/**
 * Held bytes per game, core and map, including incomplete downloads.
 * Shared files can count toward several rows. Use packageStorage for the total.
 * A map needs its full core to appear in maps. The cache keeps no play times.
 */
export async function packageInventory() {
  await refresh()
  return list()
}

export async function removePackage(gameId: string, mapId?: string) {
  if (saving?.gameId === gameId && (mapId === undefined || saving.mapId === mapId)) saving.controller.abort()
  await refresh()
  await remove(gameId, mapId)
}

export async function clearPackageCache() {
  saving?.controller.abort()
  pruning = undefined
  await clearFiles()
}
