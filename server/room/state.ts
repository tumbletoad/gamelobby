import { statColumns, type Catalog, type Match, type Setting, type Settings } from '../../sdk/catalog'
import { selectedRoom, selectionRules, stateLimit, type Room } from '../../shared/protocol'

// Both ends already have this release's field and option order. Use it for
// large rooms so even long translated choices need only one index per player.
function values(fields: Setting[], selections: Settings) {
  return fields.map(field => field.kind === 'choice'
    ? field.options.findIndex(option => option.value === selections[field.id])
    : selections[field.id])
}

function compact(catalog: Catalog, room: Room) {
  function roster(selection: Omit<Match, 'id'>) {
    const { game, map } = selectionRules(catalog, selection)!
    return {
      ...selection,
      gameSettings: values(game.settings, selection.gameSettings),
      mapSettings: values(map.settings, selection.mapSettings),
      players: selection.players.map(p => ({ ...p, settings: values(game.playerSettings, p.settings) }))
    }
  }

  // The party can change games and replace every seat while a result is open.
  // Never look up a result column against the new map.
  const { match, result } = room
  let stats
  if (result?.stats) {
    const { game, map } = selectionRules(catalog, result.match)!
    const columns = statColumns(game, map)
    stats = Object.fromEntries(Object.entries(result.stats).map(([id, row]) =>
      [id, columns.map(column => row[column.id] ?? null)]))
  }
  return {
    ...(selectedRoom(room) ? roster(room) : room), match: match && roster(match),
    seats: room.seats.map(id => room.players.findIndex(p => p.id === id)),
    ping: room.players.map(p => room.ping[p.id]),
    result: result && { ...result, match: roster(result.match), stats }
  }
}

/** Serialize the shared part once per broadcast. Only a seat's ID differs. */
export function stateEncoder(catalog: Catalog, room: Room, base?: string) {
  const plain = JSON.stringify(room)
  // Two UUIDs plus the fixed envelope fit in 128 bytes. The socket still
  // checks the complete UTF-8 message before sending it.
  const plainBytes = Buffer.byteLength(plain) + 128
  const large = plainBytes > stateLimit
  const body = large ? JSON.stringify(compact(catalog, room)) : plain
  const header = JSON.stringify({ type: large ? 'columns' : 'state', base }).slice(0, -1)
  const bytes = large ? Buffer.byteLength(body) + 128 : plainBytes
  return {
    message: (selfId: string) => header + ',"selfId":' + JSON.stringify(selfId) + ',"room":' + body + '}',
    // Even a small indexed table can restore thousands of choices at once.
    // Pace these by wire size, leaving headroom on a 1 MiB/s relay stream.
    interval: plainBytes <= 8 * 1024 ? 0 : Math.ceil(bytes * 1000 / (640 * 1024))
  }
}
