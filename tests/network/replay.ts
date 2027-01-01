import type { Authority, AuthorityFactory } from '../../sdk/authority.ts'
import { inputLimit, snapshotLimit, type Match, type Result, type RoundInfo } from '../../shared/protocol.ts'
import { Link, type Conditions } from './impairment.ts'

export interface HeadlessClient<Frame> {
  receive(payload: Uint8Array, nowMs: number): void
  frame(nowMs: number): Frame | null
  dispose(): void
}

export type ClientFactory<Frame> =
  (match: Match, selfId: string, send: (packet: Uint8Array) => void) => HeadlessClient<Frame>

export interface Replay<Frame> {
  createAuthority: AuthorityFactory
  createHeadlessClient: ClientFactory<Frame>
  match: Match
  seed: number
  seconds: number
  conditions: Conditions[]
  onFrame?(playerId: string, frame: Frame, nowMs: number): void
}

function checked(data: Uint8Array, limit: number) {
  if (!(data instanceof Uint8Array) || !data.length || data.length > limit) {
    throw new Error('Game packet exceeds the transport contract')
  }
  return data
}

/** Drive a real authority and scripted clients from one virtual clock. No wall time or sockets. */
export function replay<Frame>(options: Replay<Frame>) {
  const { match, createAuthority, createHeadlessClient, seed, seconds, conditions, onFrame } = options
  if (conditions.length !== match.players.length || !Number.isFinite(seconds) || seconds <= 0 ||
      !Number.isInteger(seed)) throw new RangeError('Expected a seed, positive duration and one path per player.')
  let now = 0
  let tick = 0
  let result: Result | null = null
  let info: RoundInfo = {}
  let game: Authority | undefined
  const clients: HeadlessClient<Frame>[] = []
  const players = match.players.map(({ id }, index) => {
    const path = conditions[index]
    const fps = path.fps ?? 60
    if (!Number.isFinite(fps) || fps < 1 || fps > 1000) throw new RangeError('Invalid frame rate')
    const salt = Math.imul(index + 1, 0x9e3779b9)
    const inputs = new Link(seed ^ salt, path, true)
    const snapshots = new Link(seed ^ salt ^ 0x85ebca6b, path, false)
    const send = (payload: Uint8Array) => inputs.send(checked(payload, inputLimit), now)
    return { id, path, fps, inputs, snapshots, send, due: 0, frames: 0, rendered: 0 }
  })
  try {
    game = createAuthority(structuredClone(match), {
      send(payload, target) {
        checked(payload, snapshotLimit)
        if (target === undefined) {
          for (const p of players) p.snapshots.send(payload, now)
        } else {
          const player = players.find(p => p.id === target)
          if (!player) throw new Error('Unknown snapshot recipient')
          player.snapshots.send(payload, now)
        }
      },
      update() {},
      finish(scores, teamScores = {}, winner = null, stats) {
        if (result) throw new Error('Match finished twice')
        result = structuredClone({ match, scores, teamScores, winner, stats, ...info })
      }
    })
    info = structuredClone({ computerPlayers: game.computerPlayers, practice: game.practice })
    for (const { id, send } of players) clients.push(createHeadlessClient(structuredClone(match), id, send))
    const { tickRate } = game
    if (!Number.isInteger(tickRate) || tickRate < 1 || tickRate > 240) throw new RangeError('Invalid game rate')
    while (!result) {
      const tickDue = (tick + 1) * 1000 / tickRate
      let next = tickDue
      for (const p of players) next = Math.min(next, p.inputs.due, p.snapshots.due, p.due)
      if (next > seconds * 1000) break
      now = next
      for (const p of players) p.inputs.deliver(now, data => game!.input(p.id, data, p.path.rttMs))
      if (now === tickDue) game.tick(++tick)
      if (result) break
      for (const [index, player] of players.entries()) {
        const client = clients[index]
        player.snapshots.deliver(now, data => client.receive(data, now))
        if (player.due !== now) continue
        player.due = ++player.frames * 1000 / player.fps
        const frame = client.frame(now)
        if (frame !== null) {
          player.rendered++
          onFrame?.(player.id, frame, now)
        }
      }
    }
    return {
      seed, tick, elapsedMs: now, result: result as Result | null, ...info,
      players: players.map(p => ({
        id: p.id, frames: p.frames, rendered: p.rendered,
        inputs: p.inputs.report(), snapshots: p.snapshots.report()
      }))
    }
  } finally {
    for (const client of clients) client.dispose()
    game?.dispose?.()
  }
}
