import type { DesktopBridge } from '../desktop/bridge'

export type Changes = Record<string, string | null>

/** Where this device keeps the profile and the rounds. Everything may throw, because storage can be blocked. */
export interface Store {
  get(key: string): string | null
  keys(): string[]
  /** Null removes an entry. Without an error all of it was kept. */
  change(changes: Changes): void
  history(): boolean
  keepHistory(on: boolean): void
}

export const offKey = 'gamelobby.history-off'
export const toldKey = 'gamelobby.history-told'
export const roundPrefix = 'gamelobby.round.'

/** Shared by the windows of one browser, for this address only. Later entries go after earlier ones. */
export const browser: Store = {
  get: key => localStorage.getItem(key),
  keys: () => Object.keys(localStorage),
  change(changes) {
    for (const [key, text] of Object.entries(changes)) text === null ? localStorage.removeItem(key) : localStorage.setItem(key, text)
  },
  history: () => localStorage.getItem(offKey) === null,
  keepHistory: on => browser.change({ [offKey]: on ? null : '1' })
}

/** The app keeps these itself, because its address changes with the port. Only a choice made there switches the history on. */
export function appStore(saved: DesktopBridge['saved']): Store & { older: boolean; trouble: boolean; clearHistory(): Promise<boolean> } {
  const found = saved.read()
  let entries = new Map(Object.entries(found?.entries ?? {}))
  let history = found?.history === true
  let older = found?.older === true
  function kept(done: boolean) {
    if (!done) throw new Error('The app did not keep this.')
  }
  return {
    get older() { return older },
    trouble: found?.trouble !== false,
    get: key => entries.get(key) ?? null,
    keys: () => [...entries.keys()],
    change(changes) {
      kept(saved.write(changes, older))
      older = false
      for (const [key, text] of Object.entries(changes)) text === null ? entries.delete(key) : entries.set(key, text)
    },
    history: () => history,
    keepHistory(on) {
      history = false
      kept(saved.keepHistory(on))
      history = on
    },
    /** Also under the app's other addresses. False when some may still be there. */
    async clearHistory() {
      older = false
      const cleared = await saved.clearHistory().catch(() => false)
      const now = saved.read()
      if (now) entries = new Map(Object.entries(now.entries))
      else if (cleared) for (const key of [...entries.keys()]) if (key.startsWith(roundPrefix)) entries.delete(key)
      return cleared
    }
  }
}

const saved = (globalThis as { gamelobby?: DesktopBridge }).gamelobby?.saved
export const app = saved && appStore(saved)
export const store: Store = app ?? browser
