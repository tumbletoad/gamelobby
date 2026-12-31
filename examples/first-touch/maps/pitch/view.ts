import type { MapView } from '../../src/core'
import { controls, marker, panel, playerColour } from '../../src/hud'
import { capsule, chalk, label, trace, type Pen, type Point } from '../../src/shapes'

const horizon = -225

/** Club Pitch: mown grass on a clear day, looking towards the far goal. */
const view: MapView = (pen, scene) => {
  const { width, height } = scene
  sky(pen, width, height)
  grass(pen, width, height)
  goal(pen)
  scoreboard(pen, scene)
  controls(pen, scene.session)
}

function sky(pen: Pen, width: number, height: number) {
  const air = pen.createLinearGradient(0, -420, 0, horizon)
  air.addColorStop(0, '#8fd0ee')
  air.addColorStop(1, '#e9f6ee')
  pen.fillStyle = air
  pen.fillRect(-width / 2, -height / 2, width, height / 2 + horizon)

  // Two rows of trees. The far one is paler.
  for (const [top, step, colour] of [[-272, 150, '#9ccbb0'], [-248, 96, '#4f9468']] as const) {
    pen.fillStyle = colour
    pen.beginPath()
    for (let x = Math.floor(-width / 2 / step) * step; x < width / 2 + step; x += step) {
      pen.ellipse(x, horizon, step * 0.62, horizon - top + Math.sin(x) * 9, 0, 0, Math.PI * 2)
    }
    pen.fill()
  }
  // The clubhouse.
  pen.fillStyle = chalk
  pen.fillRect(-452, -262, 124, 40)
  trace(pen, [[-466, -262], [-440, -290], [-340, -290], [-314, -262]], '#c5493f')
  pen.fillStyle = '#35506b'
  for (const x of [-438, -404, -370]) pen.fillRect(x, -250, 20, 15)
}

/** Lines that run away from you meet far above the goal. */
const away = (x: number, y: number): Point => [x * (y + 640) / 860, y]

function grass(pen: Pen, width: number, height: number) {
  const bottom = height / 2, stripe = 130
  pen.fillStyle = '#3c9a52'
  pen.fillRect(-width / 2, horizon, width, bottom - horizon)
  const count = Math.ceil(width / stripe) + 4
  for (let index = -count; index < count; index += 2) {
    const left = index * stripe, right = left + stripe
    trace(pen, [away(left, horizon), away(right, horizon), away(right, bottom), away(left, bottom)], '#46a95d')
  }
  const line = 'rgba(255, 253, 244, 0.8)'
  trace(pen, [[-width / 2, -192], [width / 2, -192]], line, 5)
  trace(pen, [away(-430, -192), away(-430, -130), away(430, -130), away(430, -192)], line, 5)
  trace(pen, [[-width / 2, 105], [width / 2, 105]], line, 7)
  pen.strokeStyle = line
  pen.lineWidth = 7
  pen.beginPath()
  pen.ellipse(0, 105, 215, 92, 0, 0, Math.PI * 2)
  pen.stroke()
}

function goal(pen: Pen) {
  for (let x = -110; x <= 110; x += 22) capsule(pen, x, -286, x * 1.08, -196, 1.5, 'rgba(255, 255, 255, 0.65)')
  for (let y = -270; y < -196; y += 18) capsule(pen, -118, y, 118, y, 1.5, 'rgba(255, 255, 255, 0.65)')
  trace(pen, [[-122, -192], [-122, -288], [122, -288], [122, -192]], '#ffffff', 8)
}

/** How far everyone is on the way to the last pass. */
function scoreboard(pen: Pen, { session, snapshot }: Parameters<MapView>[1]) {
  const { players, mapSettings } = session.match
  const goal = mapSettings.goal as number
  const size = 254, gap = 14
  players.forEach(({ id, name, settings }, index) => {
    const x = (index - (players.length - 1) / 2) * (size + gap) - size / 2
    const score = snapshot.scores[id] ?? 0, colour = playerColour(session, id)
    pen.beginPath()
    pen.roundRect(x, -370, size, 50, 12)
    pen.fillStyle = panel
    pen.fill()
    if (id === session.selfId) {
      pen.strokeStyle = chalk
      pen.lineWidth = 4
      pen.stroke()
    }
    marker(pen, settings.marker, x + 26, -350, 11, colour)
    label(pen, name, x + 48, -350, 23, chalk, { align: 'left', width: 108, weight: id === session.selfId ? 700 : 500 })
    label(pen, `${score} of ${goal}`, x + size - 14, -350, 23, chalk, { align: 'right', width: 90 })
    pen.fillStyle = 'rgba(255, 253, 244, 0.25)'
    pen.fillRect(x + 14, -333, size - 28, 6)
    pen.fillStyle = colour
    pen.fillRect(x + 14, -333, (size - 28) * Math.min(1, score / goal), 6)
  })
}
openMatch(view, { shirt: '#1f3264', trim: '#fffdf4', number: '#fffdf4', shorts: '#fffdf4', socks: '#fffdf4' })
