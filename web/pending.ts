import type { Profile } from './profile'

/** One field of a profile, choice by choice. Each has a path of its own within the field, and what is absent is not in the list. */
interface Part {
  list: (profile: Profile) => [path: string[], value: unknown][]
  /** Without a value the choice goes away. */
  put: (profile: Profile, path: string[], value: unknown) => Profile
}
type Values = Record<string, unknown>

const whole = (field: keyof Profile): Part => ({ list: profile => [[[], profile[field]]], put: (profile, _, value) => ({ ...profile, [field]: value }) })
/** Every ID is a choice, and a new one comes last. */
const ids = (field: 'favorites' | 'folded'): Part => ({
  list: profile => (profile[field] ?? []).map(id => [[id], true]),
  put(profile, [id], value) {
    const others = (profile[field] ?? []).filter(other => other !== id)
    return { ...profile, [field]: value ? [...others, id!] : others }
  }
})
const listed = (values: object = {}): [path: string[], value: unknown][] => Object.entries(values).map(([id, value]) => [[id], value])
function placed(values: object | undefined, id: string, value: unknown): Values {
  const { [id]: _, ...others } = (values ?? {}) as Values
  return value === undefined ? others : { ...others, [id]: value }
}

/** `aim` is no choice, because `markPlayer` puts it on whatever is stored. The type refuses a new part of a game until it stands here. */
const gameParts = Object.keys({ player: true, local: true } satisfies Record<Exclude<keyof Profile['games'][string], 'aim'>, true>) as ('player' | 'local')[]

/** Every field that a profile has. One that is not here does not compile, because a change of it would get lost while storage is blocked. */
const parts: Record<keyof Profile, Part> = {
  name: whole('name'),
  theme: whole('theme'),
  scale: whole('scale'),
  fullscreen: whole('fullscreen'),
  ahead: whole('ahead'),
  documents: {
    list: ({ documents }) => listed(documents),
    put(profile, [id], value) {
      const documents = placed(profile.documents, id!, value)
      return { ...profile, documents: Object.keys(documents).length ? documents : undefined }
    }
  },
  favorites: ids('favorites'),
  folded: ids('folded'),
  games: {
    list: ({ games }) => Object.entries(games).flatMap(([id, game]) => gameParts.flatMap(part => listed(game[part]).map(([path, value]): [string[], unknown] => [[id, part, ...path], value]))),
    put(profile, [id, part, field], value) {
      const game = profile.games[id!]
      return { ...profile, games: { ...profile.games, [id!]: { ...game, [part!]: placed(game?.[part as 'local'], field!, value) } } }
    }
  }
}

/** Every single choice in a profile under its own key. What is absent has no key. */
const choices = (profile: Profile): Map<string, unknown> =>
  new Map(Object.entries(parts).flatMap(([field, { list }]) => list(profile).filter(([, value]) => value !== undefined).map(([path, value]) => [JSON.stringify([field, ...path]), value])))
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function put(profile: Profile, key: string, value: unknown): Profile {
  const [field, ...path] = JSON.parse(key) as [keyof Profile, ...string[]]
  return parts[field].put(profile, path, value)
}

/** What a player changes, choice by choice. With `now` only where that still has what they went by. */
export function edited(from: Profile, to: Profile, now = from): Map<string, unknown> {
  const before = choices(from), after = choices(to), current = choices(now)
  return new Map([...new Set([...before.keys(), ...after.keys()])].filter(key => !equal(before.get(key), after.get(key)) && equal(before.get(key), current.get(key))).map(key => [key, after.get(key)]))
}

/** The choices of this window that could not be stored yet. */
export class Pending {
  private edits = new Map<string, { value: unknown; /** What was stored at the time. */ base: unknown; /** Nobody could look then. */ unsure: boolean }>()

  /** The favorites as the player left them, the newest last. */
  private order: string[] = []

  add(edits: Map<string, unknown>, { favorites }: Profile, stored: Profile, unsure = false) {
    this.order = favorites
    const bases = choices(stored)
    // Taken out and added again, a favorite stands at the end now. That is still to be stored, although the same ones are there.
    const moved = !equal(favorites.filter(id => stored.favorites.includes(id)), stored.favorites.filter(id => favorites.includes(id)))
    for (const [key, value] of edits) {
      // What was there before the first of several choices is still what is stored.
      const last = this.edits.get(key), base = last ? last.base : bases.get(key)
      this.edits.set(key, { value, base, unsure })
    }
    // Back to what is stored, so nothing waits any more.
    for (const [key, { value, base, unsure }] of this.edits) if (!unsure && equal(value, base) && !(moved && key.startsWith('["favorites"'))) this.edits.delete(key)
  }

  /** Looks at what is stored now. Where another window stored something else since, that is newer, and the choice from here is over for good. */
  settle(stored: Profile): boolean {
    const now = choices(stored), { size } = this.edits
    for (const [key, edit] of this.edits) {
      // The same may be stored already. Favorites also have an order, which is looked at below.
      if (edit.unsure && equal(now.get(key), edit.value) && !key.startsWith('["favorites"')) this.edits.delete(key)
      else if (edit.unsure) this.edits.set(key, { ...edit, base: now.get(key), unsure: false })
      else if (!equal(now.get(key), edit.base)) this.edits.delete(key)
    }
    // A favorite that went away and comes back is a new one, at the end.
    this.order = this.order.filter(id => stored.favorites.includes(id) || this.edits.get(JSON.stringify(['favorites', id]))?.value)
    // Another window may have brought the favorites in the very order that waited here.
    if (equal(this.onto(stored).favorites, stored.favorites)) for (const key of this.edits.keys()) if (key.startsWith('["favorites"')) this.edits.delete(key)
    return this.edits.size < size
  }

  onto(profile: Profile): Profile {
    for (const [key, { value }] of this.edits) profile = put(profile, key, value)
    if (![...this.edits.keys()].some(key => key.startsWith('["favorites"'))) return profile
    const { favorites } = profile
    return { ...profile, favorites: [...this.order.filter(id => favorites.includes(id)), ...favorites.filter(id => !this.order.includes(id))] }
  }

  get empty() { return !this.edits.size }

  clear() { this.edits.clear() }
}
