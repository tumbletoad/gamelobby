import type { Scores } from 'gamelobby-sdk'

export const positions = 6
export const missPause = 0.5

/** The host sends the whole play so a returning player can jump straight in. */
export interface Snapshot {
  turn: number
  holder: number
  target: number
  secondsLeft: number | null
  scores: Scores
  wait: Record<string, number>
  pass?: { number: number; player: string; from: number; to: number; hit: boolean }
}

export const encodeSnapshot = (play: Snapshot) => new TextEncoder().encode(JSON.stringify(play))
export const decodeSnapshot = (bytes: Uint8Array): Snapshot => JSON.parse(new TextDecoder().decode(bytes))

/** The turn the player saw in network byte order, then one byte for the receiver. */
export function encodePass(turn: number, receiver: number) {
  const bytes = new Uint8Array(5)
  new DataView(bytes.buffer).setUint32(0, turn)
  bytes[4] = receiver
  return bytes
}

/** Two people can pass at once. A late pass from the previous turn costs nothing. */
export function decodePass(bytes: Uint8Array, turn: number) {
  if (bytes.length !== 5) return null
  const seen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  return seen === turn && bytes[4] < positions ? bytes[4] : null
}
