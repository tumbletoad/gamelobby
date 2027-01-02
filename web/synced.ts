import { accepts, type Game, type Setting, type Value } from '../sdk/index'
import type { PreferenceChanges, Preferences, Reviewed } from '../shared/accounts'
import { syncedFields } from '../shared/sync'
import { knowsTheme, themeOf, type Profile, type Theme } from './profile'

const scopes = ['player', 'local'] as const
/** One thing a player can keep from either side. */
export interface Item { id: string; setting?: { game: Game; scope: typeof scopes[number]; field: Setting } }
export type Known = Value | string[]
/** What one side has for each item, as the player sees it: the default where nobody chose, and null for a value that this version does not know. */
export type Side = Record<string, Known | null>

export const itemsOf = (games: readonly Game[]): Item[] => [{ id: 'theme' }, { id: 'favorites' }, ...games.flatMap(game => scopes.flatMap(scope =>
  game[`${scope}Settings`].filter(({ id }) => syncedFields[game.id]?.[scope]?.includes(id)).map(field => ({ id: `${game.id}/${scope}/${field.id}`, setting: { game, scope, field } }))))]

/** Unset: what a null stands for. On a device that is a choice for the default, in an account a value that the service or this page cannot read. */
function side(items: Item[], { theme, favorites, games }: Preferences, unset: 'default' | 'unreadable'): Side {
  return Object.fromEntries(items.map(({ id, setting }) => {
    if (!setting) return [id, id === 'theme' ? theme ?? 'system' : favorites ?? []]
    const { game, scope, field } = setting, stored = games?.[game.id]?.[scope]?.[field.id], value = stored ?? field.default
    return [id, accepts(field, value) && !(stored === null && unset === 'unreadable') ? value : null]
  }))
}
/** What the service does not review reads as null too. It may keep a choice that it cannot show, or be unable to take one. */
export function there(items: Item[], games: readonly Game[], { preferences, reviewed }: { preferences: Preferences; reviewed: Reviewed }): Side {
  const found = side(items, preferences, 'unreadable')
  for (const { id, setting } of items) {
    if (id === 'favorites' ? !games.every(game => reviewed[game.id]) : setting && !reviewed[setting.game.id]?.[setting.scope]?.includes(setting.field.id)) found[id] = null
  }
  return found
}
/** Favourites from other hosts stay out, because this catalog cannot tell what they are. */
export const here = (items: Item[], games: readonly Game[], profile: Profile): Side => ({
  ...side(items, { ...profile, theme: themeOf(profile), favorites: profile.favorites.filter(id => games.some(game => game.id === id)) }, 'default'),
  ...!knowsTheme(profile.theme) && { theme: null }
})

/** The order of favourites is no difference worth a question. */
export const same = (a: Known | null | undefined, b: Known | null | undefined) =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every(id => b.includes(id)) : a === b

/** What makes the account equal to this device for these items. A default is no choice, so the account forgets that one. */
export function changes(items: Item[], account: Side, device: Side): PreferenceChanges {
  const patch: PreferenceChanges = {}
  for (const { id, setting } of items) {
    const old = account[id], value = device[id]!
    if (setting) {
      const { game, scope, field } = setting, scoped = (patch.games ??= {})[game.id] ??= {}
      ;(scoped[scope] ??= {})[field.id] = value === field.default ? null : value as Value
    } else if (Array.isArray(value) && Array.isArray(old)) {
      patch.favorites = { add: value.filter(id => !old.includes(id)), remove: old.filter(id => !value.includes(id)) }
    } else patch.theme = value === 'system' ? null : value as Theme
  }
  return patch
}

/** Brings the chosen values to this device. What it has beyond them stays. */
export const take = (items: Item[], known: readonly Game[], chosen: Side) => (profile: Profile): Profile => {
  const games = { ...profile.games }
  for (const { id, setting } of items) {
    const value = chosen[id]
    if (!setting || value === undefined || value === null) continue
    const { game, scope, field } = setting, stored = games[game.id]
    // For this device a default is stored as a reset, as when a player chooses it here.
    games[game.id] = { ...stored, [scope]: { ...stored?.[scope], [field.id]: scope === 'local' && value === field.default ? null : value } }
  }
  const { theme, favorites } = chosen
  return {
    ...profile, games, ...theme && { theme: theme as Theme },
    ...Array.isArray(favorites) && { favorites: [...profile.favorites.filter(id => !known.some(game => game.id === id)), ...favorites] }
  }
}
