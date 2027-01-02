import { accepts, defaults, type Setting, type Settings } from '../sdk/index'
import { store, type Store } from './store'

export type Theme = 'system' | 'light' | 'dark'

/** Everything this device remembers. Nothing here identifies an account. */
export interface Profile {
  name: string
  theme: Theme
  fullscreen: boolean
  /** Game IDs, the newest last. */
  favorites: string[]
  games: Record<string, { player?: Settings; local?: Settings }>
}

export const profileKey = 'gamelobby.profile'
/** As many characters as a party takes. Some take two places in a string, and half of one is no character. */
const nameLimit = 24
export const namePlaces = 2 * nameLimit
const whole = (text: string) => [...text.slice(0, 2 * namePlaces)].filter(character => !/\p{Cs}/u.test(character))
/** What fits of a name, with the cursor after the first part. As with maxlength, what does not fit is the end of what came in before the cursor. */
export function fitName(text: string, cursor = text.length): [string, string] {
  const before = whole(text.slice(0, cursor)), after = whole(text.slice(cursor)).slice(0, nameLimit)
  return [before.slice(0, nameLimit - after.length).join(''), after.join('')]
}

const blank: Profile = { name: '', theme: 'system', fullscreen: true, favorites: [], games: {} }

// Storage can be blocked or hold an older shape. The profile is a convenience, so start fresh.
export function loadProfile(from: Store = store): Profile {
  try {
    const { name, theme, fullscreen, favorites, games } = JSON.parse(from.get(profileKey) ?? '{}')
    return {
      name: typeof name === 'string' ? fitName(name)[0] : '',
      theme: theme === 'light' || theme === 'dark' ? theme : 'system',
      fullscreen: fullscreen !== false,
      favorites: Array.isArray(favorites) ? [...new Set(favorites.filter(id => typeof id === 'string'))] : [],
      games: games && typeof games === 'object' ? games : {}
    }
  } catch {
    return blank
  }
}

/** Changes what is stored now, which another window may have written. False when it was not kept. */
export function saveProfile(change: (profile: Profile) => Profile): boolean {
  try {
    store.change({ [profileKey]: JSON.stringify(change(loadProfile())) })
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
