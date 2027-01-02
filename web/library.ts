import type { Game, InputMethod, Platform } from '../sdk/index'
import { megabytes, type GameMap } from './rules'

export type Tab = 'home' | 'favorites' | 'cached' | 'explore'
export type FacetId = 'genre' | 'feature' | 'platform' | 'input' | 'tag'
export type SortId = 'name' | 'players' | 'round' | 'size' | 'released' | 'played'

/** What the player looks for. It stays while they visit other pages. */
export interface Filters {
  text: string
  /** A group of this size can play together. 0 asks nothing. */
  seats: number
  /** An ordinary round lasts no longer, in minutes. */
  minutes: number
  /** The game with one map for that group is no larger, in megabytes. */
  size: number
  picked: Partial<Record<FacetId, string[]>>
  /** Also the games that do not say what they run on or how they are played. */
  unsaid?: boolean
}
export interface View extends Filters { tab: Tab; sort: SortId; down: boolean }

export const noFilters: Filters = { text: '', seats: 0, minutes: 0, size: 0, picked: {}, unsaid: false }
export const firstView: View = { ...noFilters, tab: 'home', sort: 'name', down: false }

/** The view after a change. Who asked for the games that do not say did so about the filters of that moment, so the next one asks again. */
export function browsed(view: View, change: Partial<View>): View {
  const next = { ...view, ...change }
  return next.unsaid && !facets.some(({ id, silent }) => silent && next.picked[id]?.length) ? { ...next, unsaid: false } : next
}

/** What this browser holds of a game. Core says whether the game itself is complete, and only the maps listed are. The bytes also count a map that is there in part. */
export interface Kept { bytes: number; coreBytes: number; core: boolean; maps: string[]; mapBytes: Record<string, number> }
export type Shelf = { favorites: string[]; kept: Record<string, Kept>; played: Record<string, number> }

export const platformNames: Record<Platform, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android', ios: 'iPhone and iPad' }
export const inputLabels: Record<InputMethod, string> = {
  'keyboard-mouse': 'Keyboard and mouse', keyboard: 'Keyboard only', pointer: 'Mouse only', gamepad: 'Gamepad', touch: 'Touch'
}
const same = (value: string) => value

/** Every way to play a map, its default first. */
export const waysToPlay = (map: GameMap) => [{ name: map.modeName ?? map.format, teams: map.teams, fill: map.fill, teamBalance: map.teamBalance }, ...map.modes ?? []]

function features({ maps }: Game): string[] {
  const ways = maps.flatMap(waysToPlay)
  return [
    maps.some(map => map.minPlayers === 1) && 'Playable alone',
    ways.some(way => way.fill || way.teamBalance?.fill) && 'Bots',
    ways.some(way => way.teams.length === 1) && 'Co-op',
    ways.some(way => way.teams.length > 1) && 'Teams',
    maps.some(map => map.maxPlayers > 1 && waysToPlay(map).some(way => !way.teams.length)) && 'Free for all'
  ].filter(feature => feature !== false)
}

/** One group of filters. Values of a game that can have several must all match. Elsewhere any of them will do.
 *  A game may leave out what stands in a group with `silent`, and that says what nobody knows then. */
export const facets: readonly { id: FacetId; label: string; all?: true; of: (game: Game) => readonly string[]; name: (value: string) => string; silent?: string }[] = [
  { id: 'input', label: 'Controls', of: game => game.inputs ?? [], name: value => inputLabels[value as InputMethod], silent: 'how it is played' },
  { id: 'platform', label: 'Runs on', of: game => game.platforms ?? [], name: value => platformNames[value as Platform], silent: 'what it runs on' },
  { id: 'genre', label: 'Genre', of: game => [game.genre], name: same },
  { id: 'feature', label: 'Ways to play', all: true, of: features, name: same },
  { id: 'tag', label: 'Tags', all: true, of: game => game.tags ?? [], name: same }
]

/** From the smallest download that plays to the game with every map. */
export function downloadRange({ coreBytes, sharedBytes = 0, maps }: Game): [number, number] {
  const sizes = maps.map(map => map.bytes)
  return [coreBytes + Math.min(...sizes), coreBytes + sizes.reduce((sum, size) => sum + size, 0) - sharedBytes]
}
/** One number when both ends read the same. */
export function sizeText(game: Game): string {
  const [from, to] = downloadRange(game).map(megabytes) as [string, string]
  return from === to ? from : `${from.replace(/ MB$/, '')} to ${to}`
}
const holds = (map: GameMap, seats: number) => map.minPlayers <= seats && seats <= map.maxPlayers
export const fitsGroup = ({ maps }: Game, seats: number) => maps.some(map => holds(map, seats))

/** An ordinary round in every way to play a map. What a mode leaves open its map says, and then the game. */
const lengths = ({ minutes }: Pick<Game, 'minutes'>, map: GameMap) => [map, ...map.modes ?? []].map(way => way.minutes ?? map.minutes ?? minutes)
/** From the shortest to the longest. One that is unknown could be any of both. */
const span = (all: ([number, number] | undefined)[]): [number, number] | undefined =>
  all.every(length => !!length) ? [Math.min(...all.map(([from]) => from)), Math.max(...all.map(([, to]) => to))] : undefined
/** A round on one map, when the maps of a game differ. */
export const mapLength = (game: Game, map: GameMap) => game.maps.some(({ minutes, modes = [] }) => minutes || modes.some(mode => mode.minutes)) ? span(lengths(game, map)) : undefined
/** A round of this game, on any map and in any way. */
export const roundLength = (game: Pick<Game, 'minutes' | 'maps'>) => span(game.maps.flatMap(map => lengths(game, map)))
export const minutesText = (minutes?: [number, number]) => !minutes ? '' : minutes[0] === minutes[1] ? `${minutes[0]} min` : `${minutes[0]} to ${minutes[1]} min`

const ago = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' })
/** By the calendar of the player, so an evening round is yesterday after midnight. */
export function lately(at: number, now = Date.now()): string {
  const [then, today] = [at, now].map(time => new Date(time).setHours(0, 0, 0, 0)) as [number, number]
  const days = Math.round((then - today) / 86_400_000)
  return !days ? 'today' : Math.abs(days) < 14 ? ago.format(days, 'day') : Math.abs(days) < 60 ? ago.format(Math.round(days / 7), 'week') : ago.format(Math.round(days / 30), 'month')
}

/** Accents and capitals make no difference to somebody who types a name. */
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const searchable = new WeakMap<Game, string>()
function wordsOf(game: Game): string {
  let words = searchable.get(game)
  if (words === undefined) searchable.set(game, words = plain([game.name, game.genre, game.developer, ...game.tags ?? []].join(' ')))
  return words
}

/** The game with only the maps that answer everything that was asked. Each has to do so alone, or nobody gets what they came for. */
export function within(game: Game, { text, seats, minutes, size, picked }: Filters): Game {
  // A word that says nothing about the game can only be about a map.
  const words = plain(text).split(/\s+/).filter(word => !wordsOf(game).includes(word)), ways = picked.feature ?? []
  if (!words.length && !seats && !minutes && !size && !ways.length) return game
  return { ...game, maps: game.maps.filter(map => {
    const alone = { ...game, maps: [map] }, has = ways.length ? features(alone) : []
    return words.every(word => plain(map.name).includes(word)) && (!seats || holds(map, seats))
      && (!minutes || lengths(game, map).every(length => length && length[1] <= minutes))
      && (!size || downloadRange(alone)[0] <= size * 1_000_000) && ways.every(way => has.includes(way))
  }) }
}

/** Whether a game answers every question, apart from one group of filters. */
export function matches(game: Game, filters: Filters, except?: FacetId): boolean {
  const usable = within(game, filters)
  return usable.maps.length > 0
    && facets.every(({ id, all, of, silent }) => {
      const wanted = filters.picked[id]
      if (id === except || !wanted?.length) return true
      const values = of(usable)
      if (silent && filters.unsaid && !values.length) return true
      return all ? wanted.every(value => values.includes(value)) : wanted.some(value => values.includes(value))
    })
}

/** The games that only miss because they leave something out, and what that is. */
export function silentGames(games: Game[], filters: Filters): { count: number; about: string } {
  const some = games.filter(game => !matches(game, { ...filters, unsaid: false }) && matches(game, { ...filters, unsaid: true }))
  const about = facets.filter(({ id, of, silent }) => silent && filters.picked[id]?.length && some.some(game => !of(game).length)).map(({ silent }) => silent)
  return { count: some.length, about: about.join(' or ') }
}

/** How many games a section of the first tab shows, in whole rows, and how many columns the large card at its start takes. Without such a card that is 0.
 *  Only a section with less than one row of games leaves room beside them. */
export function laidOut(total: number, columns: number, rows: number, lead: boolean): { shown: number; span: number; flat?: boolean } {
  const plain = { shown: total < columns ? total : Math.min(Math.floor(total / columns), rows) * columns, span: 0 }
  if (!lead || !total || total === 2 && columns === 2) return plain
  // It has a row for itself, and whole rows below it.
  if (columns < 3) return { shown: 1 + Math.min(Math.floor((total - 1) / columns), 3 - columns) * columns, span: columns, flat: true }
  // Too few for a row, so it takes the room that is left, and all of them share one higher row.
  if (total < columns) return { shown: total, span: Math.min(columns - total + 1, 3), flat: true }
  // It is two rows high, and the others stand beside it two by two.
  const pairs = Math.min(Math.floor((total - 1) / 2), columns - 2), span = columns - pairs
  return span > 3 ? plain : { shown: 1 + 2 * pairs, span }
}

/** Who can take the place of one that leaves, the nearest first: its own list from there on and back, then the lists below it, then the ones above. */
export function successors<T>(lists: readonly (readonly T[])[], gone: T): T[] {
  const list = lists.findIndex(list => list.includes(gone)), own = lists[list] ?? [], at = own.indexOf(gone)
  return [...own.slice(at + 1), ...own.slice(0, Math.max(at, 0)).reverse(), ...lists.slice(list + 1).flat(), ...lists.slice(0, Math.max(list, 0)).flat().reverse()]
}

/** Each value of a group and how many games have it, of those that answer the other questions. The most common comes first. */
export function options(games: Game[], filters: Filters, { id, all, of, name }: typeof facets[number]) {
  const counts = new Map<string, number>()
  for (const game of games) {
    const found = matches(game, filters, all ? undefined : id) ? of(within(game, filters)) : []
    for (const value of of(game)) counts.set(value, (counts.get(value) ?? 0) + Number(found.includes(value)))
  }
  const weight = new Map([...counts.keys()].map(value => [value, games.filter(game => of(game).includes(value)).length]))
  return [...counts].map(([value, count]) => ({ value, count, label: name(value), on: !!filters.picked[id]?.includes(value) }))
    .sort((a, b) => weight.get(b.value)! - weight.get(a.value)! || a.label.localeCompare(b.label))
}

export const sorts: Record<SortId, { label: string; down: boolean; of: (game: Game, shelf: Shelf) => number | string }> = {
  name: { label: 'Name', down: false, of: game => game.name },
  players: { label: 'Players', down: true, of: game => Math.max(...game.maps.map(map => map.maxPlayers)) },
  round: { label: 'Round', down: false, of: game => roundLength(game)?.[0] ?? Infinity },
  size: { label: 'Download', down: false, of: game => downloadRange(game)[0] },
  released: { label: 'Newest', down: true, of: game => game.released ?? '' },
  played: { label: 'Last played', down: true, of: (game, { played }) => played[game.id] ?? 0 }
}

/** The games of a tab, before any filter. */
export function shelved(games: Game[], tab: Tab, { favorites, kept }: Shelf): Game[] {
  return tab === 'favorites' ? games.filter(({ id }) => favorites.includes(id)) : tab === 'cached' ? games.filter(({ id }) => kept[id]) : games
}

/** Equal games stay in the order of their names, whichever way the list runs. What is on this device counts by the room it takes here. */
export function arrange(games: Game[], { sort, down }: Pick<View, 'sort' | 'down'>, shelf: Shelf, cached = false): Game[] {
  const of = cached && sort === 'size' ? ({ id }: Game) => shelf.kept[id]?.bytes ?? 0 : sorts[sort].of
  return games.map(game => [of(game, shelf), game] as const).sort(([a, one], [b, other]) =>
    (typeof a === 'string' ? a.localeCompare(String(b)) : a === b ? 0 : a < Number(b) ? -1 : 1) * (down ? -1 : 1) || one.name.localeCompare(other.name)).map(([, game]) => game)
}

export function toggled(picked: Filters['picked'], id: FacetId, value: string): Filters['picked'] {
  const values = picked[id] ?? []
  return { ...picked, [id]: values.includes(value) ? values.filter(other => other !== value) : [...values, value] }
}
