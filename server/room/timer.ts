import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { record, tokenPattern } from '../../shared/protocol'
import type { WakeSource } from './clock'

export interface TimerReceipt { size: number; digest: string }

function valid(data: Record<string, unknown>): data is Record<string, unknown> & TimerReceipt {
  const { size, digest } = data
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= 1_000_000 &&
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
}

/** The local marker stays in the room service. Only a build receipt crosses into a worker. */
export function timerSetup(data: Record<string, unknown>) {
  if (data.type !== 'timer-setup' || Object.keys(data).length !== 4 || !valid(data) ||
      typeof data.localKey !== 'string' || !tokenPattern.test(data.localKey)) return
  return { localKey: data.localKey, receipt: { size: data.size, digest: data.digest } }
}

function executable(receipt: TimerReceipt) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.versions.electron ||
      !record(receipt) || Object.keys(receipt).length !== 2 || !valid(receipt)) return
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (!resources || !/^[a-z]:\\/i.test(resources) ||
      resources.toLowerCase() !== join(dirname(process.execPath), 'resources').toLowerCase() ||
      !lstatSync(resources).isDirectory()) return
  const file = join(resources, 'gamelobby-timer.exe')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size !== receipt.size || realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return
  if (createHash('sha256').update(readFileSync(file)).digest('hex') === receipt.digest) return file
}

export function desktopWake(receipt: TimerReceipt, signal: AbortSignal): WakeSource {
  return (pulse, fallback) => {
    if (signal.aborted) return
    try {
      const file = executable(receipt)
      if (!file) return
      const child = spawn(file, [], {
        shell: false, windowsHide: true, cwd: dirname(file), env: { SystemRoot: process.env.SystemRoot },
        stdio: ['pipe', 'pipe', 'ignore']
      })
      return supervise(child, signal, pulse, fallback)
    } catch {
      // The ordinary clock is already running. A missing resource or failed launch is optional.
      return
    }
  }
}

type TimerProcess = EventEmitter & Pick<ChildProcess, 'pid' | 'signalCode' | 'exitCode' | 'kill'> & {
  stdin?: Writable | null
  stdout?: Readable | null
}
const startup = 500, silence = 26, recovery = 1200

/** Only this process may recover after a short stall. Never restart it within a round. */
export function supervise(child: TimerProcess, signal: AbortSignal, pulse: () => void, fallback: () => void) {
  const origin = performance.now()
  let running = true, started = false, active = false, stable = 0
  let last = origin, deadline = origin + startup
  let credit = 32, interruptions = 0, window = origin
  let guard = setTimeout(retire, startup)

  function stop() {
    if (!running) return
    running = false
    clearTimeout(guard)
    signal.removeEventListener('abort', retire)
    child.stdin?.destroy()
    child.stdout?.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch { /* The timer also exits when either pipe closes. */ }
    }
  }
  function retire() {
    if (!running) return
    stop()
    fallback()
  }
  function missed() {
    if (!running || !active) return
    const now = performance.now()
    // The guard can fire early, or a more recent pulse can overtake it.
    const remaining = last + silence - now
    if (remaining > 0) {
      guard = setTimeout(missed, Math.ceil(remaining))
      return
    }
    deadline = last + silence + recovery
    if (now - window >= 1000) { window = now; interruptions = 0 }
    if (now >= deadline || ++interruptions > 4) return retire()
    active = false
    stable = 0
    clearTimeout(guard)
    guard = setTimeout(retire, Math.ceil(deadline - now))
    fallback()
  }
  function receive(block: Buffer) {
    if (!running) return
    const now = performance.now()
    const gap = now - last
    // Permit a short queue after a pause. A block always means one clock check.
    credit = Math.min(160, credit + .16 * gap)
    if (!block.length || block.length > credit || block.some(x => x !== 1)) return retire()
    credit -= block.length
    if (active && gap >= silence) missed()
    if (!running) return
    last = now
    if (!active) {
      if (now >= deadline) return retire()
      if (started) {
        stable = block.length === 1 && gap >= 3 && gap <= 15 ? stable + 1 : 0
        if (stable < 6) return
      }
      started = active = true
      clearTimeout(guard)
      guard = setTimeout(missed, silence)
    }
    pulse()
  }

  child.on('error', retire)
  child.once('exit', retire)
  // Node can report a failed launch asynchronously with neither pipe open.
  child.stdin?.on('error', retire)
  child.stdout?.on('error', retire)
  if (!child.stdin || !child.stdout) {
    retire()
    return stop
  }
  child.stdout.once('end', retire)
  child.stdout.once('close', retire)
  signal.addEventListener('abort', retire, { once: true })
  child.stdout.on('data', receive)
  return stop
}
