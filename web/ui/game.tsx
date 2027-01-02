import type { Game } from '../../sdk/index'
import type { Room } from '../../shared/protocol'
import { shownIn, type Doc } from '../documents'
import type { Lobby, State } from '../lobby'
import { within, type Filters } from '../library'
import { openingMap, partySize, type GameMap } from '../rules'
import { Icon } from './icons'
import { isLocked } from './queue'

/** What a press on a game or map does for this player. In a party it goes to the front of the queue, or to the end when there is a queue. */
export interface Choosing { party: boolean; busy: boolean; /** The queue takes no more. */ full: boolean; choose: (game: Game, map?: GameMap) => void; add?: (game: Game, map: GameMap) => void }

/** Whether the next launch is this one already. While a round runs it can only come again. */
export const isSelected = (room: Room | null, game: Game, map?: GameMap) => !!room && !isLocked(room) && room.gameId === game.id && room.mapId === map?.id

/** Whether its page is the one in view. */
export const isOpen = ({ documents }: State, { id }: Game) => { const tab = documents.open ? shownIn(documents) : undefined; return tab?.kind === 'game' && tab.id === id }

/** Whether the map opens without a download. */
export const isHere = ({ desktop, kept }: State, game: Game, map?: GameMap) => !!desktop || !!map && !!kept[game.id]?.maps.includes(map.id)
/** What is open about a game, with the map that the player found it by. */
export const docOf = (game: Game, state: State, filters?: Filters): Doc => {
  const start = startOf(game, state, filters)
  return { kind: 'game', id: game.id, map: start && start !== startOf(game, state) ? start.id : undefined }
}
/** The same for its page, which goes on from the map it was found by. */
export const startIn = (game: Game, state: State, map?: string) => startOf(map ? { ...game, maps: game.maps.filter(({ id }) => id === map) } : game, state)

/** The map that the main button of this game goes to. A party that outgrew its map gets another one. */
export const startOf = (game: Game, { room }: State, filters?: Filters) =>
  startMap(filters ? within(game, filters) : game, partySize(room), room?.gameId === game.id ? room.mapId : undefined)

export function Star({ game, lobby, state, words }: { game: Game; lobby: Lobby; state: State; words?: boolean }) {
  const on = state.profile.favorites.includes(game.id)
  return (
    <button type="button" class={`star${words ? ' button quiet' : ''}`} aria-pressed={on} aria-label={`Favorite ${game.name}`} title={on ? 'Remove from favorites' : 'Add to favorites'}
      onClick={() => lobby.favor(game.id, !on)}>
      <Icon name="star" />{words && <span>Favorite</span>}
    </button>
  )
}

/** Where someone who plays this game should start. */
export const startMap = (game: Game, party: number, current?: string) => party ? openingMap(game, party, current) : game.maps[0]
