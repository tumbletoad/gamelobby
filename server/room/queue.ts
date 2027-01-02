import { randomUUID } from 'node:crypto'
import { preferredMode, type Catalog } from '../../sdk/catalog'
import { queueLimit, selectionRules, type Player, type QueueEdit, type QueueEntry, type Room } from '../../shared/protocol'

export function entry(player: Player, gameId: string, mapId: string): QueueEntry {
  return { id: randomUUID(), gameId, mapId, addedById: player.id, addedBy: player.name }
}

export function setMode(catalog: Catalog, item: QueueEntry, preference?: string) {
  const { original } = selectionRules(catalog, item)!
  const modeId = preferredMode(original, preference)
  if (modeId) item.modeId = modeId
  else delete item.modeId
}

/** Use entry IDs so simultaneous edits never remove a different round. */
export function editQueue(catalog: Catalog, room: Room, player: Player, command: QueueEdit): string | undefined {
  const { queue } = room
  const host = player.id === room.hostId
  const locked = room.phase !== 'lobby' || room.advanceAt !== undefined
  if (command.type === 'queue-add') {
    if (queue.length >= queueLimit) return 'The queue is full.'
    const { gameId, mapId } = command
    if (!selectionRules(catalog, { gameId, mapId })) return 'That game or map is unavailable.'
    const item = entry(player, gameId, mapId)
    setMode(catalog, item, room.modePreference)
    queue.splice(command.position === 'end' ? queue.length : locked ? 1 : 0, 0, item)
    return
  }

  const from = queue.findIndex(item => item.id === command.id)
  if (from < 0) return 'That round is no longer in the queue.'
  if (locked && from === 0) return 'The current round is already starting or in play.'
  if (command.type === 'queue-remove') {
    if (!host && queue[from].addedById !== player.id) return 'Only the host can remove another player’s choice.'
    queue.splice(from, 1)
    return
  }

  if (!host) return 'Only the host can reorder the queue.'
  const before = command.beforeId === null ? queue.length : queue.findIndex(item => item.id === command.beforeId)
  if (before < 0) return 'That round is no longer in the queue.'
  if (locked && before === 0) return 'The current round is already starting or in play.'
  const [moved] = queue.splice(from, 1)
  queue.splice(before > from ? before - 1 : before, 0, moved)
}
