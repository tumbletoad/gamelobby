import { accepts, defaults, type Setting, type Settings, type Value } from '../sdk/index'
import { isScale } from '../shared/scale'
import { fitLayout, type Layout } from './documents'
import { store, type Store } from './store'

export type Theme = 'system' | 'light' | 'dark'

/** Everything this device remembers. Nothing here identifies an account. */
export interface Profile {
  name: string
  /** As it is stored, also one that only a newer version knows. See `themeOf`. */
  theme: unknown
  /** The size of the interface in percent. Missing follows the screen. It suits this device alone, so it never belongs to an account. */
  scale?: number
  fullscreen: boolean
  /** How fast the next game downloads while a round runs, in KiB per second. 0 leaves it alone. */
  ahead: number
  /** Where games and guides open on this device. Missing follows the usual. */
  documents?: Layout
  /** Game IDs, the newest last. */
  favorites: string[]
  /** The sections of the first page that the player closed. They suit this device, like the scale. */
  folded?: string[]
  /** What the player chose per game, and never a default. The choices for a kind of game and for the mouse stand here too, see `placeOf`. */
  games: Record<string, { player?: Settings; /** Null is a reset, see `Choices`. */ local?: Record<string, Value | null>; /** Who somebody was when Arena changed, see `markPlayer`. */ aim?: 'old' | 'new' }>
}

export const aheadRates = [0, 128, 256, 512]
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

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
/** The two parts of an entry say different things, so one that nobody can read costs only itself. */
const oddParts = (entry: Record<string, unknown>) => ['player', 'local'].filter(part => entry[part] !== undefined && !isRecord(entry[part]))

/** What is stored, as it stands. Undefined when there is nothing, null when it cannot be read. Blocked storage throws. */
function raw(from: Store): Record<string, unknown> | null | undefined {
  const text = from.get(profileKey)
  if (text === null) return
  try {
    const found = JSON.parse(text)
    return isRecord(found) ? found : null
  } catch {
    return null
  }
}

/** Whether somebody was here before. What is not as any version so far writes it counts as damaged, so nothing replaces it by itself. */
export function found(from: Store = store): 'nothing' | 'damaged' | 'profile' {
  try {
    const stored = raw(from)
    if (stored === undefined) return 'nothing'
    return stored && (stored.games === undefined || isRecord(stored.games) && Object.values(stored.games).every(entry => isRecord(entry) && !oddParts(entry).length)) ? 'profile' : 'damaged'
  } catch {
    return 'nothing'
  }
}

export const knowsTheme = (theme: unknown): theme is Theme => theme === 'system' || theme === 'light' || theme === 'dark'
/** What shows. A theme that this version does not know looks like the system's. */
export const themeOf = ({ theme }: Profile): Theme => knowsTheme(theme) ? theme : 'system'

/** Only the fields and shapes that this version knows. */
const fit = ({ name, theme, scale, fullscreen, ahead, documents, favorites, folded, games }: Record<string, unknown>): Profile => ({
  name: typeof name === 'string' ? fitName(name)[0] : '',
  theme: theme === undefined ? 'system' : theme,
  ...isScale(scale) && { scale },
  fullscreen: fullscreen !== false,
  ahead: aheadRates.includes(ahead as number) ? ahead as number : 256,
  ...fitLayout(documents) && { documents: fitLayout(documents) },
  favorites: Array.isArray(favorites) ? [...new Set(favorites.filter(id => typeof id === 'string'))] : [],
  ...Array.isArray(folded) && { folded: folded.filter(id => typeof id === 'string') },
  games: Object.fromEntries(Object.entries(isRecord(games) ? games : {}).flatMap(([id, entry]) => isRecord(entry) ? [[id, { ...entry, ...Object.fromEntries(oddParts(entry).map(part => [part, undefined])) }]] : []))
})

/** Undefined while storage is blocked, which says nothing about what is in it. */
export function readProfile(from: Store = store): Profile | undefined {
  try {
    return fit(raw(from) ?? {})
  } catch {}
}
// Storage can be blocked or hold an older shape. The profile is a convenience, so start fresh.
export const loadProfile = (from: Store = store): Profile => readProfile(from) ?? fit({})

/** The text to store after a change. Whatever did not change stays as it was written, also what only a newer version knows. */
export function changed(from: Store, change: (profile: Profile) => Profile): string {
  const stored = raw(from) ?? {}, before = fit(stored)
  const news = Object.entries(change(before)).filter(([key, value]) => value !== before[key as keyof Profile])
  return JSON.stringify({ ...stored, ...Object.fromEntries(news) })
}

/** The text to store when what another place holds comes along. A choice made here stays and everything else is filled in. Earlier versions wrote
 *  every field whether chosen or not, so a default from there says nothing. */
export function joined(to: Store, from: Store, games: (old: Profile['games'], own: Profile['games']) => Profile['games']): string {
  const stored = raw(to) ?? {}, other = raw(from) ?? {}, own = fit(stored), old = fit(other), plain = fit({})
  const chosen = Object.entries({ ...other, ...old }).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(plain[key as keyof Profile]))
  return JSON.stringify({
    ...Object.fromEntries(chosen), ...stored, ...!own.name && old.name && { name: old.name },
    ...old.favorites.length > 0 && { favorites: [...new Set([...old.favorites, ...own.favorites])] }, games: games(old.games, own.games)
  })
}

/** Changes what is stored now, which another window may have written. False when it was not kept. */
export function saveProfile(change: (profile: Profile) => Profile): boolean {
  try {
    store.change({ [profileKey]: changed(store, change) })
    return true
  } catch {
    return false
  }
}

/** Keep stored values the current schema still accepts, and default the rest. */
export function fitSettings(fields: Setting[], stored: Record<string, Value | null> | undefined): Settings {
  const values = defaults(fields)
  for (const field of fields) {
    const value = stored?.[field.id]
    if (accepts(field, value)) values[field.id] = value
  }
  return values
}
