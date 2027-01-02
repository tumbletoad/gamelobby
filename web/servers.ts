import type { Game } from '../sdk/index'
import type { ServerListing } from '../shared/directory'
import type { Proposal, ProposalAnswer } from '../shared/proposal'
import type { Room } from '../shared/protocol'
import type { ServerList } from './network/directory'

/** What the player wants of a server. Empty and false ask nothing. */
export interface ServerFilters { modeId: string; room: boolean; open: boolean; anyone: boolean }
export const anyServer: ServerFilters = { modeId: '', room: false, open: false, anyone: false }

/** The open servers of one game. */
export interface Servers {
  gameId: string
  /** Only a busy or unreachable directory keeps the last compatible list. */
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

/** Whether somebody has nothing left to do before the party goes. */
export const settled = (answer?: ProposalAnswer) => !!answer && (answer.choice === 'pass' || answer.access === 'approved')
const list = new Intl.ListFormat('en-GB')
/** A few names in full, or two and how many more. */
export const names = (all: string[]) => list.format(all.length > 3 ? [...all.slice(0, 2), `${all.length - 2} more`] : all)
/** What keeps the party from going, or nothing. */
export function visitNeeds({ players }: Pick<Room, 'players'>, { answers }: Proposal, selfId: string): string {
  const open = players.filter(({ id }) => !settled(answers[id]))
  // Whoever reads this comes first, because they can do something about it.
  const late = [...open.some(({ id }) => id === selfId) ? ['you'] : [], ...open.filter(({ id }) => id !== selfId).map(({ name }) => name)]
  // A name can end with the full stop itself.
  if (late.length) return `Waiting for ${names(late)}.`.replace(/\.\.$/, '.')
  return players.every(({ id }) => answers[id]?.choice === 'pass') ? 'Nobody goes along.' : ''
}

/** Whether everyone fits, by what the list last said. The server decides that itself, so nobody has to wait for this. */
export function visitCrowd({ players }: Pick<Room, 'players'>, { server, answers }: Proposal): string {
  const going = (choice: ProposalAnswer['choice']) => players.filter(({ id }) => answers[id]?.choice === choice).length
  const playing = going('play'), along = playing + going('watch'), free = Math.max(0, freePlaces(server)), { space } = server
  if (playing > free) return `${playing} want to play, and ${free === 1 ? '1 place was' : `${free} places were`} free.`
  return along > space ? `${along} want to go, and the server had room for ${space}.` : ''
}
