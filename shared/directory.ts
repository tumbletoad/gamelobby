import { protocolVersion, type Catalog } from '../sdk/catalog'
import { record } from './protocol'

export interface ServerFilter {
  gameId: string
  /** Omit to query all modes. On an individual server, absence means the map default. */
  modeId?: string
}

export interface ServerDetails extends ServerFilter {
  mapId: string
  version: string
  players: number
  places: number
  /** People who can still come in, to play or to watch. Places that are open need it too. */
  space: number
  spectators: number
  password: boolean
  accountsOnly: boolean
}

export interface ServerListing extends ServerDetails {
  id: string
  name: string
}

export interface Publication {
  public: true
  revision: string
  server: ServerDetails
}

export const serverLimit = 64
export const listingId = /^[a-f0-9]{32}$/
const token = /^[a-z][a-z0-9-]{0,47}$/

export function serverName(id: string) {
  return 'Server ' + id.slice(0, 6)
}

export function validFilter(catalog: Catalog, filter: ServerFilter) {
  const { gameId, modeId } = filter
  const game = catalog.games.find(game => game.id === gameId)
  return !!game && token.test(gameId) && (modeId === undefined ||
    (token.test(modeId) && game.maps.some(map => map.modes?.some(mode => mode.id === modeId))))
}

export function matchesFilter(server: ServerDetails, filter: ServerFilter) {
  return server.gameId === filter.gameId && (filter.modeId === undefined || server.modeId === filter.modeId)
}

function count(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** JSON only. The operator owns the catalog, and the host can select only declared values. */
export function validDetails(catalog: Catalog, value: unknown): value is ServerDetails {
  if (!record(value)) return false
  const { gameId, mapId, modeId, version, players, places, space, spectators, password, accountsOnly } = value
  const game = catalog.games.find(game => game.id === gameId)
  const map = game?.maps.find(map => map.id === mapId)
  return !!game && !!map && game.protocolVersion === protocolVersion &&
    version === game.version && Object.keys(value).length === (modeId === undefined ? 9 : 10) &&
    (modeId === undefined || !!map.modes?.some(mode => mode.id === modeId)) &&
    count(places, map.minPlayers, map.maxPlayers) && count(players, 0, places) && count(space, 0, 63) &&
    count(spectators, 0, 64) && players + spectators + space <= 64 && typeof password === 'boolean' && typeof accountsOnly === 'boolean'
}

export function validListing(catalog: Catalog, value: unknown): value is ServerListing {
  if (!record(value)) return false
  const { id, name, ...details } = value
  return typeof id === 'string' && listingId.test(id) && name === serverName(id) && validDetails(catalog, details)
}
