import { automaticScale, barHeight, scales } from '../../shared/scale.ts'

type Size = { width: number; height: number }
export type Rect = { x: number; y: number; width: number; height: number }

export const minimum = { width: 720, height: 540 }
export const sizes = { minimum, preferred: { width: 1200, height: 800 } }

/** Somebody's first window holds as much on a large screen as on a small one, as far as the screen has room. */
export function firstSize({ width, height }: Size, screen: Size) {
  const factor = automaticScale(screen) / 100
  return { width: Math.min(screen.width, Math.round(width * factor)), height: Math.min(screen.height, Math.round(height * factor)) }
}

/** What the page can ask for the bar at its top, which has the buttons of the window. */
export const isBar = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= barHeight(scales.least) && (value as number) <= barHeight(scales.most)

/** Restore saved bounds only while a grabbable part of the header is on a connected display. */
export function placement(saved: unknown, areas: Rect[], { minimum, preferred } = sizes): Partial<Rect> & { width: number; height: number } {
  const { x, y, width, height } = (saved ?? {}) as Rect
  if (![x, y, width, height].every(Number.isInteger)) return preferred
  const size = { width: Math.max(width, minimum.width), height: Math.max(height, minimum.height) }
  const reachable = areas.some(a =>
    Math.min(x + size.width, a.x + a.width) - Math.max(x, a.x) >= 160 && y >= a.y - 8 && y + 48 <= a.y + a.height)
  return reachable ? { x, y, ...size } : size
}
