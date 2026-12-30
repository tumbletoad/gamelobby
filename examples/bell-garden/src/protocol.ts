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

/** Player to authority. Two bytes: the turn the player saw and the bell they rang. */
export const encodeStrike = (turn: number, bell: number) => Uint8Array.of(turn & 255, bell)

/** Anyone can send any bytes. Return null unless this is a bell rung in the current turn. */
export function decodeStrike(bytes: Uint8Array, turn: number) {
  const [seen, bell] = bytes
  return bytes.length === 2 && seen === (turn & 255) && bell < bellCount ? bell : null
}
