// What a player has open beside the library: the page of a game or its guide, each in a tab. Nothing here knows how it is drawn.

export type Kind = 'game' | 'guide'
/** A window over the page, a page of its own or a panel beside the page. */
export type Place = 'window' | 'page' | 'side'
export const places: readonly Place[] = ['window', 'page', 'side']

export interface Doc {
  kind: Kind
  /** The game it is about. */
  id: string
  /** The map a guide is about. Without one it covers the whole game. For a game, the map that the player found it by. What they look for later changes nothing here. */
  map?: string
}
export interface Tab extends Doc {
  /** Counts what the player opened here. That starts at the top, and what the party chooses after it does not. */
  opened: number
  /** The browser refused to open this guide in a window of its own. */
  blocked?: boolean
}
export interface Documents {
  tabs: Tab[]
  /** The key of the tab in view. */
  shown: string
  /** Closed, the tabs stay as they are for the next time. */
  open: boolean
  /** Counts what the player asked for, which takes the keyboard along. What the party does is no reason for that. */
  asked: number
}
/** Where they show on this device. Missing follows the usual. */
export interface Layout { place?: Place; /** The part of the room that the panel takes beside the page. */ share?: number }

export const noDocuments: Documents = { tabs: [], shown: '', open: false, asked: 0 }
/** A game and its guide are two tabs. One game has one of each. */
export const keyOf = ({ kind, id }: Pick<Doc, 'kind' | 'id'>) => `${kind}/${id}`
export const shownIn = ({ tabs, shown }: Documents) => tabs.find(tab => keyOf(tab) === shown)

/** Shows the tab of a document, or adds one beside the tab in view. */
export function open(documents: Documents, { kind, id, map }: Doc): Documents {
  const { tabs } = documents, shown = keyOf({ kind, id }), asked = documents.asked + 1, known = tabs.find(tab => keyOf(tab) === shown)
  // Another guide starts at its top. The page of a game stays the same page.
  if (known) return { tabs: known.map === map ? tabs : tabs.map(tab => tab === known ? { kind, id, map, opened: known.opened + Number(kind === 'guide') } : tab), shown, open: true, asked }
  const at = tabs.findIndex(tab => keyOf(tab) === documents.shown) + 1 || tabs.length
  return { tabs: [...tabs.slice(0, at), { kind, id, map, opened: 0 }, ...tabs.slice(at)], shown, open: true, asked }
}

export const show = (documents: Documents, key: string): Documents =>
  documents.tabs.some(tab => keyOf(tab) === key) ? { ...documents, shown: key, open: true } : documents

/** The tab after it comes into view, or the one before it at the end. Without tabs there is nothing left to show. */
export function close(documents: Documents, key: string): Documents {
  const at = documents.tabs.findIndex(tab => keyOf(tab) === key)
  if (at < 0) return documents
  const tabs = documents.tabs.filter((_, index) => index !== at), next = tabs[at] ?? tabs[at - 1]
  return { ...documents, tabs, shown: documents.shown !== key ? documents.shown : next ? keyOf(next) : '', open: documents.open && tabs.length > 0 }
}

/** Puts a tab at another place in the row. Beyond an end it stops there. */
export function move(documents: Documents, key: string, to: number): Documents {
  const { tabs } = documents, at = tabs.findIndex(tab => keyOf(tab) === key), place = Math.max(0, Math.min(tabs.length - 1, to))
  if (at < 0 || at === place) return documents
  const others = tabs.filter((_, index) => index !== at)
  return { ...documents, tabs: [...others.slice(0, place), tabs[at]!, ...others.slice(place)] }
}

/** Shows the guide of what the party plays. Whoever reads it already goes on. */
export function attend(documents: Documents, { gameId, mapId }: { gameId: string; mapId: string }): Documents {
  const key = keyOf({ kind: 'guide', id: gameId })
  return documents.tabs.some(tab => keyOf(tab) === key) ? { ...follow(documents, null, { gameId, mapId }), shown: key, open: true } : { ...open(documents, { kind: 'guide', id: gameId, map: mapId }), asked: documents.asked }
}

/** The party chose a game and a map. Its guide goes along without a new start, and takes the place of the guide of the last choice. Other tabs belong to the player. */
export function follow(documents: Documents, before: { gameId?: string; mapId?: string } | null, { gameId, mapId }: { gameId: string; mapId: string }): Documents {
  const { tabs, shown } = documents, key = keyOf({ kind: 'guide', id: gameId })
  const known = tabs.find(tab => keyOf(tab) === key)
  const last = before?.gameId === gameId ? undefined : tabs.find(tab => tab.kind === 'guide' && tab.id === before?.gameId && tab.map !== undefined && tab.map === before.mapId)
  if (!known && !last || known?.map === mapId && !last) return documents
  const next = known ? { ...known, map: mapId, blocked: undefined } : { kind: 'guide' as const, id: gameId, map: mapId, opened: 0 }
  return {
    ...documents, shown: last && shown === keyOf(last) ? key : shown,
    // The last guide leaves. Its place goes to the new one, unless that already has its own.
    tabs: tabs.flatMap(tab => tab === known ? [next] : tab === last ? known ? [] : [next] : [tab])
  }
}

/** All sizes in rem, which grows with the interface. */
export interface Room { width: number; height: number }
/** Beside the page the panel reads down to this width, and the page keeps the other one. */
export const least = { panel: 24, page: 38.75, rail: 4.75 }
export const usualShare = 0.4
/** Where they show now. A window without room for two sides gives the panel the whole page, and the smallest have one place over everything. */
export function placeIn(place: Place, { width, height }: Room): Place | 'whole' {
  if (width < 44 || height < 24) return 'whole'
  return place === 'side' && width < least.rail + least.panel + least.page ? 'page' : place
}
/** The part of the room beside the rail that the panel can take. */
export function shares({ width }: Room, share = usualShare) {
  const room = width - least.rail, from = least.panel / room, to = Math.max(from, 1 - least.page / room)
  return { least: from, most: to, share: Math.min(to, Math.max(from, share)) }
}

/** What is stored can be anything. */
export function fitLayout(value: unknown): Layout | undefined {
  if (!value || typeof value !== 'object') return
  const { place, share } = value as Record<string, unknown>
  const layout: Layout = {
    ...places.includes(place as Place) && { place: place as Place },
    ...typeof share === 'number' && share > 0 && share < 1 && { share }
  }
  return Object.keys(layout).length ? layout : undefined
}
