import type { Game } from '../sdk/index'
import type { ServerListing } from '../shared/directory'
import type { ServerList } from './network/directory'

/** What the player wants of a server. Empty and false ask nothing. */
export interface ServerFilters { modeId: string; room: boolean; open: boolean; anyone: boolean }
export const anyServer: ServerFilters = { modeId: '', room: false, open: false, anyone: false }

/** The open servers of one game. */
export interface Servers {
  gameId: string
  /** Null until the first answer about this game. A later failure keeps what was known. */
  list: ServerListing[] | null
  looking: boolean
  problem: '' | Exclude<Extract<ServerList, { ok: false }>['reason'], 'cancelled'>
  filters: ServerFilters
}

/** Places somebody can still get. Whoever only watches takes up space as well. */
export const freePlaces = ({ places, players, space }: ServerListing) => Math.min(places - players, space)

/** Everyone who goes along needs a place. */
export const fitsParty = (server: ServerListing, party: number) => freePlaces(server) >= Math.max(1, party)

/** Where the party can go comes first, and there the liveliest server. */
export const choose = (list: ServerListing[], { modeId, room, open, anyone }: ServerFilters, party: number) => list
  .filter(server => (!modeId || server.modeId === modeId) && (!room || fitsParty(server, party)) && (!open || !server.password) && (!anyone || !server.accountsOnly))
  .sort((a, b) => Number(fitsParty(b, party)) - Number(fitsParty(a, party)) || b.players - a.players || a.id.localeCompare(b.id))

/** Every other way to play that a map of the game offers. A server on the map's own way says none. */
export const gameModes = (game: Game) => [...new Map(game.maps.flatMap(map => map.modes ?? []).map(({ id, name }) => [id, name]))]
