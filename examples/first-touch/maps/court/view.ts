import type { Team } from 'gamelobby-sdk'
import type { MapView } from '../../src/core'
import { controls, panel } from '../../src/hud'
import { capsule, chalk, disc, ink, label, oval, trace, type Pen, type Point } from '../../src/shapes'

// Supplied by build.mjs from this map's entry in game.json.
declare const MAP_TEAMS: Team[]

const horizon = -205

/** Street Court: a painted hard court between houses, with the lights just on. */
const view: MapView = (pen, scene) => {
  const { width, height } = scene
  street(pen, width, height)
  court(pen, width, height)
  scoreboard(pen, scene)
  controls(pen, scene.session)
}

function street(pen: Pen, width: number, height: number) {
  const dusk = pen.createLinearGradient(0, -430, 0, horizon)
  dusk.addColorStop(0, '#2b2856')
  dusk.addColorStop(0.65, '#a4527f')
  dusk.addColorStop(1, '#f3a378')
  pen.fillStyle = dusk
  pen.fillRect(-width / 2, -height / 2, width, height / 2 + horizon)

  // Houses of different heights, the same ones every time. A few people are home.
  for (let index = -Math.ceil(width / 260); index <= width / 260; index++) {
    const x = index * 130, top = -262 - Math.abs(Math.sin(index * 2.3)) * 62
    pen.fillStyle = index % 2 ? '#262347' : '#1f1c3b'
    pen.fillRect(x, top, 131, horizon - top)
    pen.fillStyle = '#ffd08a'
    for (let window = 0; window < 3; window++) {
      if ((index * 5 + window * 3) % 4 === 0) pen.fillRect(x + 22 + window * 34, top + 18, 15, 20)
    }
  }
  pen.fillStyle = '#454070'
  pen.fillRect(-width / 2, horizon - 22, width, 22)
}

/** Lines that run away from you meet far above the wall. */
const away = (x: number, y: number): Point => [x * (y + 700) / 940, y]

function court(pen: Pen, width: number, height: number) {
  const bottom = height / 2
  pen.fillStyle = '#2d2a58'
  pen.fillRect(-width / 2, horizon, width, bottom - horizon)
  trace(pen, [away(-660, -178), away(660, -178), away(660, bottom), away(-660, bottom)], '#4a3f8f')
  // The painted area in front of the goal.
  pen.fillStyle = '#7a4a98'
  pen.beginPath()
  pen.ellipse(0, -178, 250, 78, 0, 0, Math.PI)
  pen.fill()

  // Light falls on the middle of the court.
  const light = pen.createRadialGradient(0, 120, 60, 0, 120, 620)
  light.addColorStop(0, 'rgba(255, 190, 150, 0.24)')
  light.addColorStop(1, 'rgba(255, 190, 150, 0)')
  pen.fillStyle = light
  pen.fillRect(-width / 2, horizon, width, bottom - horizon)

  const line = 'rgba(246, 240, 228, 0.75)'
  trace(pen, [away(-660, bottom), away(-660, -178), away(660, -178), away(660, bottom)], line, 6)
  pen.strokeStyle = line
  pen.lineWidth = 6
  pen.beginPath()
  pen.ellipse(0, -178, 250, 78, 0, 0, Math.PI)
  pen.stroke()
  trace(pen, [away(-660, 120), away(660, 120)], line, 7)
  oval(pen, 0, 120, 13, 6, line)

  // A small goal with a square frame, and a light on each side.
  trace(pen, [[-86, -178], [-86, -250], [86, -250], [86, -178]], '#f6f0e4', 9)
  for (const side of [-1, 1]) {
    capsule(pen, side * 480, -180, side * 480, -300, 8, '#15132b')
    oval(pen, side * 480, -300, 62, 34, 'rgba(255, 240, 205, 0.22)')
    for (const lamp of [-20, 0, 20]) disc(pen, side * 480 + lamp, -300, 8, '#fff3d0')
  }
}

function scoreboard(pen: Pen, { session, snapshot, secondsLeft }: Parameters<MapView>[1]) {
  const { players, mapSettings } = session.match
  const mine = players.find(({ id }) => id === session.selfId)?.team
  const box = (x: number, width: number, colour: string) => {
    pen.beginPath()
    pen.roundRect(x, -370, width, 50, 12)
    pen.fillStyle = colour
    pen.fill()
  }
  box(-70, 140, panel)
  label(pen, String(Math.ceil(secondsLeft)), 0, -348, 34, chalk, { weight: 800 })
  pen.fillStyle = chalk
  pen.fillRect(-56, -328, 112 * secondsLeft / (mapSettings.seconds as number), 4)

  MAP_TEAMS.forEach(({ id, name, color }, index) => {
    const side = index ? 1 : -1, x = side * 200
    const score = players.reduce((sum, player) => sum + (player.team === id ? snapshot.scores[player.id] ?? 0 : 0), 0)
    box(x - 120, 240, color)
    if (id === mine) {
      pen.strokeStyle = chalk
      pen.lineWidth = 5
      pen.stroke()
    }
    label(pen, name, x + side * 104, -344, 26, ink, { align: index ? 'right' : 'left', width: 130 })
    label(pen, String(score), x - side * 104, -344, 38, ink, { align: index ? 'left' : 'right', weight: 800, width: 90 })
  })
}
openMatch(view, { shirt: '#f6f0e4', trim: '#14171c', number: '#14171c', shorts: '#22222f', socks: '#f6f0e4' }, MAP_TEAMS)
