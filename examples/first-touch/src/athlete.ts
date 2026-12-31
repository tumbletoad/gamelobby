import { capsule, disc, font, trace, type Pen } from './shapes'

/** What an athlete wears. Both teams share the same six, so a kit never looks like a side. */
export interface Kit {
  shirt: string
  trim: string
  number: string
  shorts: string
  socks: string
}
export interface Look {
  number: number
  kit: Kit
  /** Raises an arm and asks for the ball. */
  calling: boolean
  /** Runs from 1 to 0 while this athlete kicks. */
  kick: number
  /** Which way the ball goes: -1 for left, 1 for right. */
  towards: number
  /** Seconds, for breathing and waving. Keep it at 0 when the player asked for less motion. */
  time: number
}

const skins = ['#8d5a3b', '#e8b48f', '#5b3928', '#d79a72', '#f0c4a3', '#74482f']
const hairs = ['#1f1a1c', '#7a4526', '#17141a', '#2a2024', '#d9a441', '#241a18']

/** Stands with both feet at 0, 0 and is about 170 units tall. */
export function athlete(pen: Pen, { number, kit, calling, kick, towards, time }: Look) {
  const skin = skins[(number - 1) % skins.length]
  const breath = Math.sin(time * 3 + number * 1.7) * 1.5
  const wave = calling ? Math.sin(time * 9) * 7 : 0

  // Legs. The kicking one swings towards the receiver.
  for (const side of [-1, 1]) {
    const swing = side === towards ? kick * towards * 34 : 0
    const foot = side * 21 + swing, knee = side * 19 + swing * 0.4, lift = Math.abs(swing) * 0.5
    capsule(pen, side * 14, -62, knee, -36, 17, skin)
    capsule(pen, knee, -31, foot, -9 - lift, 16, kit.socks)
    capsule(pen, foot - 3, -5 - lift, foot + side * 9, -5 - lift, 12, '#16181d')
  }
  pen.fillStyle = kit.shorts
  pen.beginPath()
  pen.moveTo(-29, -78)
  pen.lineTo(29, -78)
  pen.lineTo(33, -45)
  pen.lineTo(4, -45)
  pen.lineTo(0, -56)
  pen.lineTo(-4, -45)
  pen.lineTo(-33, -45)
  pen.fill()

  pen.save()
  pen.translate(0, breath)
  const hair = hairs[(number - 1) % hairs.length]
  if (number === 2) capsule(pen, 0, -150, 0, -122, 40, hair)
  // Arms. The hand on the open side goes up, clear of the head.
  for (const side of [-1, 1]) {
    const up = calling && side === 1
    const elbow = up ? [56, -138] : [side * 50, -92]
    const hand = up ? [58 + wave, -172] : [side * 56, -70]
    capsule(pen, elbow[0], elbow[1], hand[0], hand[1], 13, skin)
    if (up) disc(pen, hand[0], hand[1] - 3, 9, skin)
    capsule(pen, side * 31, -119, elbow[0] - side * 3, elbow[1] + (up ? 5 : -5), 20, kit.shirt)
  }
  pen.fillStyle = kit.shirt
  pen.beginPath()
  pen.moveTo(-39, -122)
  pen.quadraticCurveTo(-20, -132, 0, -132)
  pen.quadraticCurveTo(20, -132, 39, -122)
  pen.lineTo(32, -72)
  pen.lineTo(-32, -72)
  pen.fill()
  // The light comes from the left.
  trace(pen, [[15, -131], [39, -122], [32, -72], [15, -72]], 'rgba(10, 14, 30, 0.12)')
  pen.fillStyle = kit.trim
  pen.fillRect(-32, -77, 64, 5)

  // The number is the largest thing on the shirt, so it survives a small window.
  pen.fillStyle = kit.number
  pen.font = `800 48px ${font}`
  pen.textAlign = 'center'
  pen.textBaseline = 'middle'
  pen.fillText(String(number), 0, -100)

  capsule(pen, 0, -140, 0, -130, 13, skin)
  head(pen, number, skin, hair)
  pen.restore()
}

/** Six different heads, so nobody is only a number. */
function head(pen: Pen, number: number, skin: string, hair: string) {
  if (number === 5) disc(pen, 0, -177, 10, hair)
  if (number === 3) disc(pen, 0, -157, 23, hair)
  disc(pen, 0, -152, 17, skin)
  // Hair from ear to ear, a little higher on some.
  pen.fillStyle = hair
  pen.beginPath()
  pen.arc(0, -153, 18, Math.PI * 1.02, Math.PI * 1.98)
  pen.quadraticCurveTo(0, number % 2 ? -166 : -160, -18, -154)
  pen.fill()
  if (number === 4) {
    pen.fillStyle = '#f7f3e8'
    pen.fillRect(-17, -163, 34, 5)
  }
}
