import type { Scores } from 'gamelobby-sdk'

/** The two messages of this game. The authority and the browser share this file. */
export const bellCount = 6

/** A player who hits a dark bell cannot ring for this many seconds. */
export const missPause = 0.5

/** Authority to players. Every snapshot is complete, so a lost one does no harm. */
export interface Snapshot {
  /** Goes up by one each time another bell starts to glow. */
  turn: number
  glowing: number
  /** Null on a map without a clock. */
  secondsLeft: number | null
  scores: Scores
  /** Seconds each player must wait before they can ring again. */
  wait: Record<string, number>
  /** The latest strike, for the animation. The number tells two strikes apart. */
  strike?: { number: number; player: string; bell: number; hit: boolean }
}

export const encodeSnapshot = (snapshot: Snapshot) => new TextEncoder().encode(JSON.stringify(snapshot))
export const decodeSnapshot = (bytes: Uint8Array): Snapshot => JSON.parse(new TextDecoder().decode(bytes))

/** Four bytes of turn number in network order, then one byte for the bell. */
export function encodeStrike(turn: number, bell: number) {
  const bytes = new Uint8Array(5)
  new DataView(bytes.buffer).setUint32(0, turn)
  bytes[4] = bell
  return bytes
}

/** A slow strike can reach the host after another player has started a new turn. */
export function decodeStrike(bytes: Uint8Array, turn: number) {
  if (bytes.length !== 5) return null
  const seen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  const bell = bytes[4]
  return seen === turn && bell < bellCount ? bell : null
}
