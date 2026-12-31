import { athlete } from './athlete'
import type { Scene } from './core'
import { marker, playerColour } from './hud'
import { capsule, chalk, disc, ink, label, oval, trace, type Pen, type Point } from './shapes'

/** Means one thing on both maps: this athlete is open. */
export const open = '#ffe03d'

/** Whoever stands closer to the camera is larger. */
export const depth = (y: number) => 1 + y / 1500

/** Everything that belongs to the play itself. The map has already drawn the ground below it. */
export function drawTeam(pen: Pen, { session, snapshot, layout, teams, kit, aim, wait, time, sincePass, still }: Scene) {
  const { holder, target, pass } = snapshot
  const me = session.match.players.find(player => player.id === session.selfId)!
  const mine = playerColour(session, me.id, teams)
  const pulse = still ? 0 : Math.sin(time * 6)
  const flying = pass && !still && sincePass < 0.4
  const kick = flying ? 1 - sincePass / 0.4 : 0

  openSpot(pen, layout[target], pulse)
  pen.save()
  pen.globalAlpha = wait > 0 ? 0.4 : 1
  if (aim !== holder && !wait) lane(pen, layout[holder], layout[aim], mine, aim === target)
  selection(pen, layout[aim], mine)
  marker(pen, me.settings.marker, layout[aim][0], layout[aim][1] + 34 * depth(layout[aim][1]), 17, mine)
  pen.restore()

  // Whoever stands further away comes first.
  for (const index of [...layout.keys()].sort((a, b) => layout[a][1] - layout[b][1])) {
    const [x, y] = layout[index], kicking = pass?.from === index
    pen.save()
    pen.translate(x, y)
    pen.scale(depth(y), depth(y))
    oval(pen, 0, 0, 44, 12, 'rgba(10, 14, 20, 0.35)')
    athlete(pen, {
      number: index + 1, kit, calling: index === target,
      kick: kicking ? kick : 0, towards: kicking && layout[pass.to][0] < x ? -1 : 1, time: still ? 0 : time
    })
    pen.restore()
    if (index === holder && !flying) ball(pen, x + 6, y + 17, depth(y) * 1.2, 0)
  }

  if (flying) flight(pen, layout[pass.from], layout[pass.to], sincePass / 0.4, pass.hit, playerColour(session, pass.player, teams))
  call(pen, layout[target], target + 1, pulse)
  // Show the confirmation when the ball arrives. A mistake shows at once.
  const age = (sincePass - (pass?.hit && !still ? 0.3 : 0)) / 0.5
  if (pass && age >= 0 && age < 1) verdict(pen, layout[pass.to], pass.hit, still ? 0 : age, playerColour(session, pass.player, teams))
}

/** The open athlete stands on a bright spot. */
export function openSpot(pen: Pen, [x, y]: Point, pulse: number) {
  const size = depth(y)
  oval(pen, x, y, (76 + pulse * 5) * size, (28 + pulse * 2) * size, ink)
  oval(pen, x, y, (70 + pulse * 5) * size, (24 + pulse * 2) * size, open)
}

/** The open athlete also calls out their own number. */
export function call(pen: Pen, [x, y]: Point, number: number, pulse: number) {
  const size = depth(y)
  pen.save()
  pen.translate(x - 8 * size, y - 184 * size)
  pen.scale(size * (1 + pulse * 0.04), size * (1 + pulse * 0.04))
  for (const [colour, grow] of [[ink, 5], [open, 0]] as const) {
    trace(pen, [[-12 - grow, -12], [14 + grow, -12], [6, 10 + grow * 1.6]], colour)
    pen.beginPath()
    pen.roundRect(-34 - grow, -58 - grow, 68 + grow * 2, 48 + grow * 2, 17)
    pen.fillStyle = colour
    pen.fill()
  }
  label(pen, String(number), 0, -33, 42, ink, { weight: 800 })
  pen.restore()
}

/** Four corners on the ground around the athlete you chose. */
export function selection(pen: Pen, [x, y]: Point, colour: string) {
  const size = depth(y)
  for (const [width, paint] of [[17, ink], [10, colour]] as const) {
    for (const a of [-1, 1]) for (const b of [-1, 1]) {
      const cornerX = x + a * 88 * size, cornerY = y + b * 36 * size
      trace(pen, [[cornerX - a * 34 * size, cornerY], [cornerX, cornerY], [cornerX, cornerY - b * 20 * size]], paint, width * size)
    }
  }
}

/** Where your pass would go. Dashes turn into a full line once the athlete you chose is open. */
export function lane(pen: Pen, from: Point, to: Point, colour: string, ready: boolean) {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0])
  const reach = Math.hypot(to[0] - from[0], to[1] - from[1])
  // Stops in front of the corners, which are wider than they are high.
  const gap = 1 / Math.hypot(Math.cos(angle) / 118, Math.sin(angle) / 62)
  const end = reach - gap
  if (end < 60) return
  pen.save()
  pen.translate(...from)
  pen.rotate(angle)
  for (const [grow, paint] of [[4, ink], [0, colour]] as const) {
    if (!ready) pen.setLineDash([26, 24])
    pen.lineCap = 'butt'
    pen.lineWidth = 11 + grow * 2
    pen.strokeStyle = paint
    pen.beginPath()
    pen.moveTo(46, 0)
    pen.lineTo(end - 30, 0)
    pen.stroke()
    pen.setLineDash([])
    trace(pen, [[end - 34 - grow, -25 - grow * 1.6], [end + grow * 1.8, 0], [end - 34 - grow, 25 + grow * 1.6]], paint)
  }
  pen.restore()
}

export function ball(pen: Pen, x: number, y: number, size: number, turn: number) {
  pen.save()
  pen.translate(x, y - 15 * size)
  pen.scale(size, size)
  disc(pen, 0, 0, 18, ink)
  disc(pen, 0, 0, 15, chalk)
  pen.rotate(turn)
  // One dark patch in the middle and the tips of five more.
  const corner = (index: number, radius: number): Point => [Math.sin(index * Math.PI * 0.4) * radius, -Math.cos(index * Math.PI * 0.4) * radius]
  trace(pen, [0, 1, 2, 3, 4].map(index => corner(index, 6)), ink)
  for (let index = 0; index < 5; index++) trace(pen, [corner(index, 6), corner(index, 13)], ink, 2.5)
  pen.restore()
}

/** Follows the ball from one pair of feet to the next. A false pass comes back. Age runs from 0 to 1. */
export function flight(pen: Pen, from: Point, to: Point, age: number, good: boolean, colour: string) {
  const at = good ? 1 - (1 - age) ** 2 : Math.sin(age * Math.PI) * 0.45
  const spot = (share: number): Point => [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share]
  const [x, y] = spot(at), [tailX, tailY] = spot(Math.max(0, at - 0.3))
  pen.save()
  pen.globalAlpha = 0.7 * (1 - age * 0.6)
  capsule(pen, tailX, tailY - 12, x, y - 12, 14, colour)
  pen.restore()
  const height = Math.sin(at * Math.PI) * 34
  oval(pen, x, y, 17, 6, 'rgba(10, 14, 20, 0.35)')
  ball(pen, x, y - height, depth(y) * 1.1, at * 9)
}

/** A good pass opens a ring. A false one leaves a cross. Age runs from 0 to 1. */
export function verdict(pen: Pen, [x, y]: Point, good: boolean, age: number, colour: string) {
  const size = depth(y)
  pen.save()
  pen.globalAlpha = 1 - age ** 3
  pen.translate(x, y - (good ? 0 : 98 * size))
  for (const [grow, paint] of [[8, ink], [0, colour]] as const) {
    if (good) {
      pen.beginPath()
      pen.ellipse(0, 0, (80 + age * 70) * size, (30 + age * 27) * size, 0, 0, Math.PI * 2)
      pen.strokeStyle = paint
      pen.lineWidth = 10 + grow
      pen.stroke()
    } else {
      trace(pen, [[-34, -34], [34, 34]], paint, 17 + grow)
      trace(pen, [[34, -34], [-34, 34]], paint, 17 + grow)
    }
  }
  pen.restore()
}
