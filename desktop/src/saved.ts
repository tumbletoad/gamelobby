import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Entries, Saved } from '../bridge.ts'

const fileLimit = 4 * 1024 * 1024
/** The page keeps fifty. It adds one before it drops the oldest. */
const roundLimit = 60
/** What the page may keep here, and how long its text can be. */
const kinds: [RegExp, number][] = [
  [/^gamelobby\.profile$/, 64 * 1024], [/^gamelobby\.history-told$/, 1], [/^gamelobby\.round\.[0-9a-z.-]{1,60}$/, 32 * 1024]
]
const isRound = (key: string) => key.startsWith('gamelobby.round.')
const fits = (key: string, text: unknown): text is string =>
  typeof text === 'string' && kinds.some(([name, limit]) => name.test(key) && text.length <= limit)
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Writes to the disk itself. A power cut leaves the old file or the new one. */
function replace(file: string, text: string) {
  const next = file + '.new'
  rmSync(next, { force: true })
  const handle = openSync(next, 'wx', 0o600)
  try {
    writeFileSync(handle, text)
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
  renameSync(next, file)
}

/**
 * What this computer remembers for the player. The page's own storage belongs to its address, and that changes with
 * the port the lobby gets. The page decides what its entries mean and checks them. This only holds them.
 *
 * The history has a file of its own. Only a player's choice writes it, and only with it are rounds kept. Whatever is
 * missing, damaged or in doubt therefore means off, and to switch it off takes no room on a full disk.
 */
export function createSaved(folder: string, clearBrowser: () => Promise<void>) {
  const file = join(folder, 'saved.json')
  const consent = join(folder, 'history-on')
  let entries: Entries = {}
  /** Older rounds may still be in the browser's storage, under any port. The player wants them gone. */
  let clearing = false
  let trouble = false
  /** A file this version cannot read may still be good. Nothing replaces it. */
  let locked = false
  let history = false
  let undecided = false

  try {
    const handle = openSync(file, 'r')
    let text = ''
    try {
      // No version up to this one writes more, so it is not for this one to replace.
      locked = fstatSync(handle).size > fileLimit
      if (!locked) text = readFileSync(handle, 'utf8')
    } finally {
      closeSync(handle)
    }
    const found: unknown = parse(text)
    locked ||= isRecord(found) && typeof found.version === 'number' && found.version > 1
    if (isRecord(found) && found.version === 1 && isRecord(found.entries)) {
      const all = Object.entries(found.entries)
      const good = all.filter((entry): entry is [string, string] => fits(...entry))
      entries = Object.fromEntries(good)
      clearing = found.clearing === true
      trouble = good.length < all.length
    } else trouble = true
  } catch (error) {
    trouble = locked = (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  try {
    history = statSync(consent).size === 2 && readFileSync(consent, 'utf8') === 'on'
  } catch {
    // Never chosen, switched off or unreadable.
  }

  function write(next: Entries, clear = clearing): boolean {
    if (locked) return false
    try {
      const text = JSON.stringify({ version: 1, ...clear && { clearing: true }, entries: next })
      if (Buffer.byteLength(text) > fileLimit) return false
      replace(file, text)
    } catch (error) {
      console.error('Could not save.', error)
      return false
    }
    entries = next
    clearing = clear
    return true
  }

  /** Either step is enough. A file that cannot go can often still be emptied. */
  function forget(): boolean {
    let gone = false
    try {
      const handle = openSync(consent, 'r+')
      try {
        ftruncateSync(handle)
        fsyncSync(handle)
        gone = true
      } finally {
        closeSync(handle)
      }
    } catch (error) {
      gone = (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    try {
      rmSync(consent, { force: true })
      gone = true
    } catch (error) {
      if (!gone) console.error('Could not switch the history off.', error)
    }
    undecided = !gone
    return gone
  }

  let sweeping: Promise<boolean> | undefined
  /** One at a time. Whoever asks meanwhile gets the same answer. */
  const clearOlder = () => sweeping ??= sweep().finally(() => { sweeping = undefined })
  async function sweep(): Promise<boolean> {
    try {
      await clearBrowser()
    } catch (error) {
      console.error('Could not clear the older storage.', error)
      return false
    }
    // If this fails, the next start does it once more. That could take what an earlier version leaves until then.
    return write(entries, false)
  }
  if (clearing) void clearOlder()

  /** Rounds from before this file. Nothing comes back after a clear, also not when damage hides that there was one. */
  let older = !clearing && !trouble

  return {
    read: (): Saved => ({ entries, history, older, trouble }),
    /** All of it or nothing. A new round needs the history to be on. Older ones may come along once. */
    write(changes: unknown, takesOlder = false): boolean {
      if (!isRecord(changes)) return false
      const next = { ...entries }
      for (const [key, text] of Object.entries(changes)) {
        if (text === null) delete next[key]
        else if (!fits(key, text) || isRound(key) && !(key in entries) && !history && !(takesOlder && older)) return false
        else next[key] = text
      }
      if (Object.keys(next).filter(isRound).length > roundLimit) return false
      if (JSON.stringify(next) !== JSON.stringify(entries) && !write(next)) return false
      if (takesOlder) older = false
      return true
    },
    /** False when the choice does not outlast this run. Off holds until then all the same. */
    keepHistory(on: unknown): boolean {
      if (typeof on !== 'boolean') return false
      history = false
      if (!on) return forget()
      try {
        replace(consent, 'on')
      } catch (error) {
        console.error('Could not switch the history on.', error)
        return false
      }
      undecided = false
      return history = true
    },
    /** False when some of it may still be there. */
    async clearHistory(): Promise<boolean> {
      older = false
      // The start is at it already, and nothing here has to go first.
      if (sweeping && !Object.keys(entries).some(isRound)) return sweeping
      if (!write(Object.fromEntries(Object.entries(entries).filter(([key]) => !isRound(key))), true) && !locked) return false
      // A file this version cannot read stays, and may hold rounds.
      return clearOlder()
    },
    /** The last chance for a choice that could not be saved. */
    quit() { if (undecided) forget() }
  }
}

function parse(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}
