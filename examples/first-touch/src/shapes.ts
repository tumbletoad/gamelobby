/** Simple shapes and text. Sizes are in stage units: every map fits in 1100 by 760 around the centre. */
export type Pen = CanvasRenderingContext2D
export type Point = [x: number, y: number]

export const ink = '#14171c'
export const chalk = '#fffdf4'
export const font = 'system-ui, sans-serif'

export function disc(pen: Pen, x: number, y: number, radius: number, colour: string) {
  oval(pen, x, y, radius, radius, colour)
}
export function oval(pen: Pen, x: number, y: number, width: number, height: number, colour: string) {
  pen.fillStyle = colour
  pen.beginPath()
  pen.ellipse(x, y, width, height, 0, 0, Math.PI * 2)
  pen.fill()
}
/** A line with round ends, which makes a good arm or leg. */
export function capsule(pen: Pen, x: number, y: number, toX: number, toY: number, width: number, colour: string) {
  pen.strokeStyle = colour
  pen.lineWidth = width
  pen.lineCap = 'round'
  pen.beginPath()
  pen.moveTo(x, y)
  pen.lineTo(toX, toY)
  pen.stroke()
}
/** A line on the ground, or a filled area with that outline. */
export function trace(pen: Pen, points: Point[], colour: string, width = 0) {
  pen.beginPath()
  for (const [x, y] of points) pen.lineTo(x, y)
  if (width) {
    pen.strokeStyle = colour
    pen.lineWidth = width
    pen.lineCap = pen.lineJoin = 'round'
    pen.stroke()
  } else {
    pen.fillStyle = colour
    pen.fill()
  }
}
/** Text that is too wide ends in dots. */
export function label(pen: Pen, text: string, x: number, y: number, size: number, colour: string,
                      { align = 'center' as CanvasTextAlign, weight = 700, width = 400 } = {}) {
  pen.font = `${weight} ${size}px ${font}`
  pen.textAlign = align
  pen.textBaseline = 'middle'
  pen.fillStyle = colour
  let shown = text
  while (shown.length > 1 && pen.measureText(shown).width > width) shown = shown.replace(/…$/, '').slice(0, -1).trimEnd() + '…'
  pen.fillText(shown, x, y)
}
