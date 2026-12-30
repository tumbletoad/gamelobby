/** Shapes both maps use. Sizes are in stage units: every map fits in 1000 by 800 around the centre. */
export type Pen = CanvasRenderingContext2D

export const gold = '#ffd25a'
export const cream = '#fff4d6'
export const font = 'system-ui, sans-serif'

export function disc(pen: Pen, x: number, y: number, radius: number, colour: string) {
  pen.fillStyle = colour
  pen.beginPath()
  pen.arc(x, y, radius, 0, Math.PI * 2)
  pen.fill()
}

/** The glow has a shape as well as a colour: only the bell to ring has rays. */
export function bell(pen: Pen, look: { glowing: boolean; aimed: boolean; swing: number; pulse: number }) {
  if (look.glowing) {
    pen.strokeStyle = gold
    pen.lineWidth = 7
    pen.lineCap = 'round'
    pen.beginPath()
    for (let ray = 0; ray < 9; ray++) {
      const angle = Math.PI * (0.94 + ray * 0.14)
      const end = 84 + look.pulse * 5
      pen.moveTo(Math.cos(angle) * 69, Math.sin(angle) * 69 + 8)
      pen.lineTo(Math.cos(angle) * end, Math.sin(angle) * end + 8)
    }
    pen.stroke()
  }
  pen.save()
  pen.translate(0, -50)
  pen.rotate(look.swing)
  const metal = look.glowing ? gold : '#74888f'
  disc(pen, 0, 104, 11, metal)
  pen.beginPath()
  pen.arc(0, 4, 8, 0, Math.PI * 2)
  pen.moveTo(-52, 98)
  pen.bezierCurveTo(-34, 82, -38, 62, -35, 44)
  pen.bezierCurveTo(-32, 22, -18, 12, 0, 12)
  pen.bezierCurveTo(18, 12, 32, 22, 35, 44)
  pen.bezierCurveTo(38, 62, 34, 82, 52, 98)
  pen.closePath()
  if (look.aimed) {
    pen.strokeStyle = cream
    pen.lineWidth = 12
    pen.lineJoin = 'round'
    pen.stroke()
  }
  pen.fillStyle = metal
  pen.fill()
  pen.fillStyle = look.glowing ? '#c98a1b' : '#4d5f66'
  pen.fillRect(-36, 74, 72, 6)
  pen.restore()
}

/** A player's own shape, chosen in the lobby. */
export function marker(pen: Pen, shape: unknown, x: number, y: number, size: number, colour: string) {
  if (shape === 'round') return disc(pen, x, y, size * 0.85, colour)
  pen.fillStyle = colour
  pen.beginPath()
  pen.moveTo(x, y - size)
  pen.lineTo(x + size, y + (shape === 'diamond' ? 0 : size * 0.8))
  if (shape === 'diamond') pen.lineTo(x, y + size)
  pen.lineTo(x - size, y + (shape === 'diamond' ? 0 : size * 0.8))
  pen.fill()
}

/** A ring spreads from a hit. A cross marks a miss. Age runs from 0 to 1. */
export function strikeMark(pen: Pen, hit: boolean, age: number, colour: string) {
  pen.save()
  pen.globalAlpha = 1 - age
  pen.lineCap = 'round'
  pen.beginPath()
  pen.strokeStyle = cream
  if (hit) {
    pen.lineWidth = 18
    pen.arc(0, 0, 70 + age * 60, 0, Math.PI * 2)
    pen.stroke()
    pen.strokeStyle = colour
    pen.lineWidth = 11
  } else {
    pen.lineWidth = 12
    pen.moveTo(-26, -26)
    pen.lineTo(26, 26)
    pen.moveTo(26, -26)
    pen.lineTo(-26, 26)
  }
  pen.stroke()
  pen.restore()
}
