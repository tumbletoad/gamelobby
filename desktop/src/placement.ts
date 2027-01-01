export type Rect = { x: number; y: number; width: number; height: number }

export const minimum = { width: 720, height: 540 }
export const sizes = { minimum, preferred: { width: 1200, height: 800 } }

/** Restore saved bounds only while a grabbable part of the header is on a connected display. */
export function placement(saved: unknown, areas: Rect[], { minimum, preferred } = sizes): Partial<Rect> & { width: number; height: number } {
  const { x, y, width, height } = (saved ?? {}) as Rect
  if (![x, y, width, height].every(Number.isInteger)) return preferred
  const size = { width: Math.max(width, minimum.width), height: Math.max(height, minimum.height) }
  const reachable = areas.some(a =>
    Math.min(x + size.width, a.x + a.width) - Math.max(x, a.x) >= 160 && y >= a.y - 8 && y + 48 <= a.y + a.height)
  return reachable ? { x, y, ...size } : size
}
