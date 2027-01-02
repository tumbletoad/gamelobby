import type { Player } from '../../shared/protocol'

type Traffic = 'input' | 'snapshot' | 'spectators'

// Fit the room's 60-packet burst even if the worker has not begun to read.
// At the wire limits this holds 1 MiB of input and 512 KiB of snapshots per
// player. Broadcasts and the shared spectator stream have separate queues.
const limit = { input: 64, snapshot: 8, spectators: 2 }

/** MessagePort has no backpressure. Share only counts, never game bytes or session data.
 * Each counter has one producer and one consumer. Control messages always bypass this budget. */
export class PortBudget {
  private readonly slots: Map<string, number>
  readonly pending: Int32Array<SharedArrayBuffer>

  constructor(players: readonly Pick<Player, 'id'>[], pending?: Int32Array<SharedArrayBuffer>) {
    this.slots = new Map(players.map(({ id }, index) => [id, index]))
    this.pending = pending ?? new Int32Array(new SharedArrayBuffer((2 * players.length + 2) * 4))
  }

  private index(kind: Traffic, id?: string) {
    if (kind === 'spectators') return id === undefined ? 2 * this.slots.size + 1 : undefined
    if (id === undefined) return kind === 'snapshot' ? 2 * this.slots.size : undefined
    const slot = this.slots.get(id)
    if (slot !== undefined) return kind === 'input' ? slot : this.slots.size + slot
  }

  claim(kind: Traffic, id?: string) {
    const index = this.index(kind, id)
    // Between this check and the increment, the consumer can only free space.
    if (index === undefined || Atomics.load(this.pending, index) >= limit[kind]) return false
    Atomics.add(this.pending, index, 1)
    return true
  }

  received(kind: Traffic, id?: string) {
    const index = this.index(kind, id)
    if (index !== undefined) Atomics.sub(this.pending, index, 1)
  }
}
