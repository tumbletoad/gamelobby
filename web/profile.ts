import { accepts, defaults, type Setting, type Settings } from '../sdk/index'

export type Theme = 'system' | 'light' | 'dark'

/** Everything this device remembers. Nothing here identifies an account. */
export interface Profile {
  name: string
  theme: Theme
  fullscreen: boolean
  /** Keep finished rounds on this device. */
  record: boolean
  games: Record<string, { player?: Settings; local?: Settings }>
}

export const profileKey = 'gamelobby.profile'
const blank: Profile = { name: '', theme: 'system', fullscreen: true, record: true, games: {} }

// Storage can be blocked or hold an older shape. The profile is a convenience, so start fresh.
export function loadProfile(read = () => localStorage.getItem(profileKey)): Profile {
  try {
    const { name, theme, fullscreen, record, games } = JSON.parse(read() ?? '{}')
    return {
      name: typeof name === 'string' ? name.slice(0, 24) : '',
      theme: theme === 'light' || theme === 'dark' ? theme : 'system',
      fullscreen: fullscreen !== false,
      record: record !== false,
      games: games && typeof games === 'object' ? games : {}
    }
  } catch {
    return blank
  }
}

/** Changes what is stored now, which another window may have written. False when it was not kept. */
export function saveProfile(change: (profile: Profile) => Profile): boolean {
  try {
    localStorage.setItem(profileKey, JSON.stringify(change(loadProfile())))
    return true
  } catch {
    return false
  }
}

/** Keep stored values the current schema still accepts, and default the rest. */
export function fitSettings(fields: Setting[], stored: Settings | undefined): Settings {
  const values = defaults(fields)
  for (const field of fields) {
    const value = stored?.[field.id]
    if (accepts(field, value)) values[field.id] = value
  }
  return values
}
