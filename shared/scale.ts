// How large the interface is, in percent of the sizes in its styles. Only the lobby follows it. A game never does.

export const scales = { least: 75, most: 200, step: 5 }
type Box = { width: number; height: number }

const inSteps = (percent: number, round = Math.round) => round(percent / scales.step) * scales.step

/** Whether somebody can have chosen this. What is stored can be anything. */
export const isScale = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= scales.least && (value as number) <= scales.most && (value as number) % scales.step === 0

/** What suits a screen. Its size already counts what the system enlarges, so a dense screen gets nothing extra. */
export function automaticScale({ width, height }: Box): number {
  const short = Math.min(width, height)
  return inSteps(100 * Math.min(1.6, Math.max(1, 1 + (short - 864) / 2100)))
}

/** The smallest window that holds the interface, in its own sizes. */
const least = { width: 320, height: 360 }

/** As much of it as a window has room for. A small window never makes it smaller than usual. Text is the size the browser gives plain text, in pixels. */
export function fittingScale(wanted: number, { width, height }: Box, text = 16): number {
  const room = 100 * Math.min(width / least.width, height / least.height) * 16 / text
  return Math.min(wanted, Math.max(100, inSteps(room, Math.floor)))
}

/** The bar at the top in pixels, 48 at 100%. In steps of four it ends on a whole pixel of every common screen, and the game below it stays sharp. */
export const barHeight = (percent: number, text = 16) => 4 * Math.round(12 * percent / 100 * text / 16)
