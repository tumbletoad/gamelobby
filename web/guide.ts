import { resolveMode, type Game, type GuideSection, type Setting } from '../sdk/index'
import type { Room } from '../shared/protocol'
import { modeName, type GameMap } from './rules'
import { remOf } from './scale'

/** What the guide is open on. Without a map it covers the whole game. */
export interface Guide {
  gameId: string
  mapId?: string
  /** Counts what the player opened. That starts at the top, and what the party chooses after it does not. */
  opened?: number
  /** The window it moved to. Otherwise it is a panel in the lobby. */
  page?: Window
  /** The browser refused to open that window. */
  blocked?: boolean
  /** Where the player was reading when it moved. */
  place?: number
}

export const hasGuide = (game: Game, map?: GameMap) => !!game.guide?.length || (map ? [map] : game.maps).some(map => map.guide?.length)

/** A section that comes from a setting has its ID, and its entries have the value of their option. Labels can be the same. */
export interface Section extends GuideSection {
  id?: string
  entries?: (NonNullable<GuideSection['entries']>[number] & { id?: string })[]
}

/** What the options of a choice do, where the game says so. */
export const choicesAsSections = (fields: Setting[]): Section[] => fields.flatMap(field => {
  const entries = field.kind === 'choice' ? field.options.flatMap(({ value: id, label: name, description: text }) => text ? [{ id, name, text }] : []) : []
  return entries.length ? [{ id: field.id, title: field.label, entries }] : []
})

/** What counts on the chosen map, in the mode the party has there, or on every map in its standard mode.
 *  The sections a map brings are about its standard mode. Another mode speaks through its description and its settings. */
export function mapParts(game: Game, chosen: GameMap | undefined, room: Room | null) {
  const setup = room && room.phase !== 'lobby' && room.match || room
  const modeId = chosen && setup?.gameId === game.id && setup.mapId === chosen.id ? setup.modeId : undefined
  return (chosen ? [chosen] : game.maps).flatMap(map => {
    const rules = resolveMode(map, modeId)
    if (!rules) return []
    const sections: Section[] = [...modeId === undefined && map.guide || [], ...choicesAsSections(rules.settings)]
    // What a mode is about belongs here. The description of the map itself sells it, and stands on the page of the game.
    const description = modeId === undefined ? undefined : rules.description
    return sections.length || description ? [{ id: map.id, name: map.name, image: map.image, ...map.modes && { mode: modeName(map, modeId) }, ...description && { description }, sections }] : []
  })
}

/** The desktop app knows the window by this name. */
const name = 'gamelobby-guide'

/** A redraw can arrive before the guide tells the lobby that it closed or went to another site. */
export function guideDocument(page: Window): Document | undefined {
  try {
    return page.closed ? undefined : page.document
  } catch {
    return undefined
  }
}

/** A blank window of this page, which draws in it. It is no page of the host, so a link that opens the lobby only once serves both.
 *  Null when the browser blocks it. `changed` hears when it is empty again or closed. */
export function openGuidePage(changed: (page: Window) => void): Window | null {
  const size = (rem: number) => Math.round(rem * remOf(document))
  const page = window.open('', name, `popup,width=${size(45)},height=${size(50)}`)
  if (!page) return null
  const close = () => page.close()
  window.addEventListener('pagehide', close)
  function furnish() {
    const { document: blank } = page!
    blank.documentElement.lang = 'en'
    // The styles come from the same address again. Their rules as text would miss borders, which browsers write out incompletely.
    blank.head.replaceChildren(...[...document.querySelectorAll<HTMLLinkElement>('link')].map(link => {
      const copy = blank.importNode(link)
      copy.href = link.href
      return copy
    }))
    // Closing it and loading it again look the same at first.
    page!.addEventListener('pagehide', () => setTimeout(settle, 100))
  }
  function settle() {
    try {
      if (!page!.closed) {
        furnish()
        return changed(page!)
      }
    } catch {
      // It went to another address.
      close()
    }
    window.removeEventListener('pagehide', close)
    changed(page!)
  }
  furnish()
  return page
}
