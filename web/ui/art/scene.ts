// The Bore: two players race for one weapon at the lit end of a tunnel.
// The scene is modelled in metres and projected here, so every edge shares one perspective.
// x points right, y up, z into the tunnel. Original artwork, covered by the repository license.

type Rgb = readonly [number, number, number]
type Point = readonly [x: number, y: number, z: number]

const WIDTH = 2400
const HEIGHT = 1000
const HORIZON = 430
const FOCAL = 1300
const EYE = { x: -3, y: 2 }

const RADIUS = 30
const MOUTH = 150
const FLOOR = -20
const BAY = 10
const SIDES = 56

const INK: Rgb = [9, 16, 18]
const STEEL: Rgb = [27, 42, 44]
const PATINA: Rgb = [70, 132, 122]
const HAZE: Rgb = [192, 208, 190]
const PALE: Rgb = [240, 235, 212]
const SODIUM = '#f2b33d'
const RED = '#ff5a46'
const BLUE = '#4ea1ff'

const clamp = (v: number) => Math.min(1, Math.max(0, v))
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]
const scale = (c: Rgb, k: number): Rgb => [c[0] * k, c[1] * k, c[2] * k]
const css = (c: Rgb) => `rgb(${c.map((v) => Math.round(Math.min(255, v))).join()})`
/** Repeatable variation, so the tunnel looks the same on every load. */
const noise = (a: number, b: number) => {
  const v = Math.sin(a * 127.1 + b * 311.7) * 43758.5453
  return v - Math.floor(v)
}

const project = ([x, y, z]: Point): [number, number] => [
  WIDTH / 2 + (FOCAL * (x - EYE.x)) / z,
  HORIZON - (FOCAL * (y - EYE.y)) / z,
]
const at = (p: Point) => project(p).map((v) => v.toFixed(1)).join(' ')
const line = (...points: Point[]) => `M${points.map(at).join('L')}`
const shape = (...points: Point[]) => `${line(...points)}Z`
const fill = (d: string, color: string, extra = '') => `<path d="${d}" fill="${color}" ${extra}/>`
const stroke = (d: string, color: string, width: number, extra = '') =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width.toFixed(2)}" ${extra}/>`

/** Air between the eye and a surface at depth z. */
const air = (color: Rgb, z: number) => mix(color, HAZE, 0.78 * clamp((z - 12) / 138) ** 1.35)

const around = (angle: number, radius: number, z: number): Point => [
  Math.cos(angle) * radius,
  Math.sin(angle) * radius,
  z,
]

function ring(radius: number, z: number): string {
  return shape(...Array.from({ length: 72 }, (_, i) => around((i / 72) * Math.PI * 2, radius, z)))
}

function tunnel(): string {
  let out = ''
  const step = (Math.PI * 2) / SIDES
  for (let z = MOUTH - BAY; z >= 20; z -= BAY) {
    const light = clamp((z - 14) / (MOUTH - 14))
    const wall = mix(INK, mix(PATINA, HAZE, light ** 1.6), light ** 1.3)
    // One path per tone keeps the panelled wall small.
    const tones = new Map<string, string>()
    for (let i = 0; i < SIDES; i++) {
      const angle = i * step
      const grain = noise(i, z)
      const tone = 0.86 + 0.16 * Math.sin(angle) + (grain > 0.84 ? -0.17 : grain * 0.1)
      const color = css(scale(wall, Math.round(tone * 25) / 25))
      const quad = shape(
        around(angle, RADIUS, z),
        around(angle + step, RADIUS, z),
        around(angle + step, RADIUS, z + BAY),
        around(angle, RADIUS, z + BAY),
      )
      tones.set(color, (tones.get(color) ?? '') + quad)
    }
    for (const [color, d] of tones) out += fill(d, color, `stroke="${color}" stroke-width=".8"`)
    out += stroke(ring(RADIUS, z + BAY / 2), css(scale(wall, 0.72)), 0.5 + light)

    // The rib faces us, away from the light. Its inner edge catches it.
    const lip = RADIUS - 1.5
    out += fill(ring(RADIUS + 0.2, z) + ring(lip, z), css(scale(wall, 0.5)), 'fill-rule="evenodd"')
    out += fill(ring(lip, z) + ring(lip, z + 1.6), css(mix(wall, mix(PATINA, PALE, light), 0.2 + light * 0.32)), 'fill-rule="evenodd"')

    let bolts = ''
    for (let i = 0; i < SIDES; i++) bolts += line(around((i + 0.5) * step, lip + 0.6, z), around((i + 0.62) * step, lip + 0.6, z))
    out += stroke(bolts, css(scale(wall, 0.95)), 260 / z)

    for (const angle of [0.62, Math.PI - 0.62]) {
      const lamp = line(around(angle - 0.025, lip - 0.1, z), around(angle + 0.025, lip - 0.1, z))
      if (z % 20 === 0) out += stroke(lamp, SODIUM, 520 / z)
    }
  }
  return out
}

/** Service pipes hug the wall and carry the eye to the mouth. */
function pipes(): string {
  let out = ''
  for (const [angle, width] of [[0.2, 0.9], [0.27, 0.5], [2.72, 1.2], [2.84, 0.6], [1.95, 0.7]] as const) {
    for (let z = MOUTH - BAY; z >= 20; z -= BAY) {
      const light = clamp((z - 14) / (MOUTH - 14))
      const base = air(scale(STEEL, 0.75), z)
      const half = width / RADIUS
      const run = (a: number, b: number) =>
        shape(around(a, 27.8, z), around(b, 27.8, z), around(b, 27.8, z + BAY), around(a, 27.8, z + BAY))
      out += fill(run(angle - half, angle + half), css(base))
      out += fill(run(angle + half * 0.15, angle + half * 0.55), css(mix(base, HAZE, 0.12 + light * 0.25)))
      out += fill(
        shape(around(angle - half * 1.5, 27.4, z), around(angle + half * 1.5, 27.4, z), around(angle + half * 1.5, 27.4, z + 0.8), around(angle - half * 1.5, 27.4, z + 0.8)),
        css(scale(base, 0.7)),
      )
    }
  }
  return out
}

function floor(): string {
  const half = Math.sqrt(RADIUS ** 2 - FLOOR ** 2)
  let out = fill(shape([-half, FLOOR, 24], [half, FLOOR, 24], [half, FLOOR, MOUTH], [-half, FLOOR, MOUTH]), 'url(#bore-floor)')
  let seams = ''
  for (let z = 30; z < MOUTH; z += 5) seams += line([-half, FLOOR, z], [half, FLOOR, z])
  for (const x of [-15, -7.5, 7.5, 15]) seams += line([x, FLOOR, 24], [x, FLOOR, MOUTH])
  out += stroke(seams, css(INK), 1.1, 'opacity=".4"')

  // Standing water breaks the daylight into strips.
  let gleam = ''
  for (let i = 0; i < 120; i++) {
    const z = 36 + 112 * noise(i, 3) ** 0.7
    const reach = 3 + 8 * noise(i, 5)
    const x = (noise(i, 7) - 0.5) * 15
    const depth = 0.12 + z * 0.0035
    gleam += shape([x - reach, FLOOR, z], [x + reach * 0.6, FLOOR, z - depth], [x + reach, FLOOR, z], [x - reach * 0.4, FLOOR, z + depth])
  }
  return out + fill(gleam, css(PALE), 'opacity=".34"')
}

/** What lies outside: a works on the plain, seen through the mouth. */
function daylight(): string {
  const [cx, cy] = project([0, 0, MOUTH])
  const r = (FOCAL * RADIUS) / MOUTH
  const base = cy + 96
  const tower = (x: number, w: number, h: number) =>
    `M${x - w} ${base}Q${x - w * 0.5} ${base - h * 0.6} ${x - w * 0.62} ${base - h}H${x + w * 0.62}Q${x + w * 0.5} ${base - h * 0.6} ${x + w} ${base}Z`
  const block = (x: number, w: number, h: number) => `M${x} ${base}V${base - h}H${x + w}V${base}Z`
  const far = tower(cx - 150, 44, 118) + tower(cx - 72, 34, 92) + block(cx + 60, 200, 26) + block(cx + 128, 9, 150) + block(cx + 150, 7, 122)
  const near = block(cx - 260, 150, 18) + block(cx - 40, 60, 34) + block(cx - 22, 6, 74) + block(cx + 20, 90, 22) + block(cx + 178, 90, 46) + block(cx + 196, 12, 82)
  return `<g clip-path="url(#bore-mouth)">
    <rect x="${cx - r}" y="${cy - r}" width="${r * 2}" height="${r * 2}" fill="url(#bore-sky)"/>
    <circle cx="${cx + 62}" cy="${cy - 62}" r="37" fill="#fffbea"/>
    <path d="${far}" fill="#c3cdbb"/>
    <path d="${near}" fill="#a3b3a6"/>
    <rect x="${cx - r}" y="${base}" width="${r * 2}" height="${r}" fill="#aab9aa"/>
  </g>`
}

interface Finish {
  color?: Rgb
  /** Panel joints across and down the face we see. */
  panels?: readonly [across: number, down: number]
}

/** A solid block, lit from behind by the mouth. */
function box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, { color = STEEL, panels }: Finish = {}): string {
  const front = air(scale(color, 0.8), z0)
  const top = air(mix(color, PALE, 0.4), z0)
  const side = air(mix(color, PALE, 0.15), z0)
  let out = ''
  if (y1 < EYE.y) out += fill(shape([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]), css(top))
  if (y0 > EYE.y) out += fill(shape([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]), css(scale(front, 0.7)))
  if (x1 < EYE.x) out += fill(shape([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]), css(side))
  if (x0 > EYE.x) out += fill(shape([x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]), css(side))
  out += fill(shape([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]), css(front))
  if (panels) {
    let joints = ''
    for (let i = 1; i < panels[0]; i++) {
      const x = x0 + ((x1 - x0) * i) / panels[0]
      joints += line([x, y0, z0], [x, y1, z0])
    }
    for (let i = 1; i < panels[1]; i++) {
      const y = y0 + ((y1 - y0) * i) / panels[1]
      joints += line([x0, y, z0], [x1, y, z0])
    }
    out += stroke(joints, css(scale(front, 0.62)), 70 / z0)
  }
  return out + stroke(line([x0, y1, z0], [x1, y1, z0]), css(air(mix(color, PALE, 0.62), z0)), 90 / z0)
}

function railing(x0: number, x1: number, y: number, z: number, color: Rgb = STEEL): string {
  let d = line([x0, y + 1.3, z], [x1, y + 1.3, z]) + line([x0, y + 0.7, z], [x1, y + 0.7, z])
  const posts = Math.round((x1 - x0) / 1.8)
  for (let i = 0; i <= posts; i++) {
    const x = x0 + ((x1 - x0) * i) / posts
    d += line([x, y, z], [x, y + 1.3, z])
  }
  return stroke(d, css(air(scale(color, 0.7), z)), 105 / z)
}

/** The high crossing: one flat truss, black against the sky. */
function bridge(): string {
  const z = 98
  const [low, high] = [9, 13]
  let web = line([-29, high, z], [29, high, z])
  for (let x = -28; x < 28; x += 4) web += line([x, low, z], [x + 2, high, z], [x + 4, low, z]) + line([x, low, z], [x, high, z])
  const color = css(air(scale(STEEL, 0.7), z))
  return stroke(web, color, 3.4) + box(-29, 29, low - 1, low, z, z + 4) + stroke(line([-29, high, z], [29, high, z]), color, 6)
}

function crane(): string {
  const z = 78
  const x = 8.5
  const color = css(air(scale(STEEL, 0.6), z))
  const [hx, hy] = project([x, 13, z])
  return (
    box(-25, 25, 21, 22.6, z, z + 3) +
    box(x - 2, x + 2, 19.6, 21, z - 1, z + 3) +
    stroke(line([x - 0.5, 19.6, z], [x - 0.5, 14, z]) + line([x + 0.5, 19.6, z], [x + 0.5, 14, z]), color, 2) +
    box(x - 1, x + 1, 13, 14.6, z, z + 1) +
    `<path d="M${hx} ${hy}v10c14 2 16 24 0 25c-9 0-13-6-12-13" fill="none" stroke="${color}" stroke-width="5"/>`
  )
}

function booth(): string {
  const z = 72
  let panes = ''
  for (let i = 0; i < 5; i++) panes += shape([-25 + i * 1.5, 6.6, z], [-23.8 + i * 1.5, 6.6, z], [-23.8 + i * 1.5, 8.2, z], [-25 + i * 1.5, 8.2, z])
  return box(-28, -16.6, 3.6, 10, z, z + 9, { panels: [4, 1] }) + fill(panes, SODIUM, 'opacity=".9"') + box(-28, -16, 10, 10.7, z - 0.6, z + 9) + railing(-16.6, -12, 3.6, z) + box(-16.6, -12, 3, 3.6, z, z + 6)
}

/** Slanted struts carry the ledges into the wall. */
function strut(x0: number, y0: number, x1: number, y1: number, z: number): string {
  const color = css(air(scale(STEEL, 0.6), z))
  return stroke(line([x0, y0, z], [x1, y1, z]), color, 1050 / z) + stroke(line([x0, y0 + 0.35, z], [x1, y1 + 0.35, z]), css(air(mix(STEEL, PALE, 0.35), z)), 80 / z)
}

/** An eight-sided slab. The weapon waits on the middle one. */
function octagon(cx: number, cz: number, radius: number, y0: number, y1: number): string {
  const corner = (i: number, y: number): Point => {
    const angle = (i + 0.5) * (Math.PI / 4)
    return [cx + Math.cos(angle) * radius, y, cz + Math.sin(angle) * radius]
  }
  const all = Array.from({ length: 8 }, (_, i) => i)
  let out = ''
  for (const i of [3, 7, 4, 6, 5]) {
    const facing = i === 5 ? 0.8 : i === 4 || i === 6 ? 1 : 1.3
    out += fill(shape(corner(i, y0), corner(i + 1, y0), corner(i + 1, y1), corner(i, y1)), css(air(scale(STEEL, facing), cz - radius)))
  }
  out += fill(shape(...all.map((i) => corner(i, y1))), css(air(mix(STEEL, PALE, 0.42), cz)))
  return out + stroke(line(...[4, 5, 6, 7].map((i) => corner(i, y1))), css(air(mix(STEEL, PALE, 0.75), cz)), 1.8)
}

function flatRing(cx: number, y: number, cz: number, radius: number): string {
  return shape(...Array.from({ length: 40 }, (_, i): Point => {
    const angle = (i / 40) * Math.PI * 2
    return [cx + Math.cos(angle) * radius, y, cz + Math.sin(angle) * radius]
  }))
}

function weapon(): string {
  const [x, y] = project([1, -4.9, 61])
  return `${stroke(flatRing(1, -7.98, 61, 2.6), SODIUM, 3)}${stroke(flatRing(1, -7.98, 61, 1.7), SODIUM, 1.4, 'opacity=".7"')}
  <ellipse cx="${x}" cy="${y + 8}" rx="120" ry="96" fill="url(#bore-charge)"/>
  <g transform="translate(${x} ${y}) rotate(-9)" stroke-linejoin="round">
    <path d="M-46 -9H-20L-14 -15H22L26 -9H50V3H26L20 9H4L-1 25H-13L-9 9H-22L-46 15Z" fill="#141d1e" stroke="${SODIUM}" stroke-width="2.4"/>
    <path d="M-8 -9H18M-8 -3H18M32 -3H50" stroke="${SODIUM}" stroke-width="3.4" fill="none"/>
  </g>`
}

/** Holds the angle. */
function marksman(): string {
  const z = 45
  const [x, y] = project([-10.9, 0, z])
  return `<g transform="translate(${x} ${y}) scale(.78)" fill="#0c1416" stroke="#0c1416" stroke-linejoin="round">
    <path d="M-20 0L-13 -25L-2 -48M19 0L17 -27L3 -48" fill="none" stroke-width="11"/>
    <path d="M-27 0h15M13 0h16" stroke-width="6"/>
    <path d="M-12 -44H11L17 -79L-3 -86L-15 -74Z"/>
    <path d="M1 -86L3 -99L14 -103L23 -96L21 -87L12 -83Z"/>
    <path d="M0 -74L13 -60L31 -63" fill="none" stroke-width="8"/>
    <path d="M7 -76L60 -62L59 -56L34 -60L29 -51L22 -53L23 -64L5 -69Z" stroke-width="2"/>
    <path d="M-16 -83L3 -87L7 -73L-12 -67Z" fill="${RED}" stroke="none"/>
    <path d="M14 -95L23 -93" stroke="${RED}" stroke-width="4"/>
  </g>`
}

/** Knows the jump. */
function runner(): string {
  const [x, y] = project([8, -5.9, 54])
  return `<g transform="translate(${x} ${y}) scale(.84)" fill="#0c1416" stroke="#0c1416" stroke-linejoin="round">
    <path d="M9 -50L31 -37L57 -41M57 -41L63 -49" fill="none" stroke-width="10"/>
    <path d="M1 -48L-22 -41L-20 -15L-29 -13" fill="none" stroke-width="11"/>
    <path d="M-17 -80L4 -90L17 -53L-3 -43Z"/>
    <path d="M-28 -97L-17 -106L-5 -101L-3 -90L-12 -84L-25 -88Z"/>
    <path d="M-10 -77L-30 -70L-51 -79" fill="none" stroke-width="8"/>
    <path d="M4 -80L24 -74L31 -60" fill="none" stroke-width="8"/>
    <path d="M20 -62L56 -56L55 -50L32 -53L29 -45L22 -47Z" stroke-width="2"/>
    <path d="M-8 -89L9 -92L15 -77L-2 -72Z" fill="${BLUE}" stroke="none"/>
    <path d="M-28 -94L-18 -93" stroke="${BLUE}" stroke-width="4"/>
  </g>`
}

function platforms(): string {
  const redZ = 42
  const blueZ = 48
  return [
    // Lower route behind the weapon.
    box(-20, 20, -14.2, -13, 88, 94, { panels: [10, 1] }),
    railing(-20, 20, -13, 88),
    ...[-16, -6, 6, 16].map((x) => box(x - 0.8, x + 0.8, FLOOR, -14.2, 89, 91)),
    box(-0.8, 2.8, -13.2, -12.4, 66, 88),

    box(-0.9, 2.9, FLOOR, -10.4, 59, 63, { panels: [1, 4] }),
    octagon(1, 61, 3.6, -10.6, -9.4),
    octagon(1, 61, 5.4, -9.4, -8),
    weapon(),

    // Red holds the high ledge.
    strut(-28, -11, -13, -1.8, redZ + 1),
    strut(-25.5, -16, -19, -1.8, redZ + 1),
    box(-30, -9.4, -1.8, 0, redZ, redZ + 9, { panels: [7, 1] }),
    box(-30, -16, 0, 3, redZ + 5, redZ + 9, { panels: [4, 2] }),
    fill([0, 1, 2].map((i) => shape([-15 + i * 1.5, -1.45, redZ], [-14.1 + i * 1.5, -1.45, redZ], [-14.55 + i * 1.5, -0.4, redZ])).join(''), RED),
    marksman(),

    // Blue leaves the low one.
    box(14.5, 17, FLOOR, -12.4, blueZ + 2, blueZ + 5, { panels: [1, 4] }),
    box(12, 27, -12.6, -10.8, blueZ, blueZ + 12, { panels: [6, 1] }),
    box(18.5, 27, -10.8, -7, blueZ + 5, blueZ + 12, { panels: [3, 2] }),
    railing(18.5, 26, -7, blueZ + 5),
    fill([0, 1, 2].map((i) => shape([13 + i * 1.5, -12.2, blueZ], [13.9 + i * 1.5, -12.2, blueZ], [13.9 + i * 1.5, -11.3, blueZ], [13 + i * 1.5, -11.3, blueZ])).join(''), BLUE),
    runner(),
  ].join('')
}

/** Unlit steel close to the eye frames the view. */
function foreground(): string {
  const dark = css(scale(INK, 0.8))
  const edge = css(mix(INK, HAZE, 0.2))
  const z = 14
  const post = (x0: number, x1: number, lit: number) =>
    fill(shape([x0, -12, z], [x1, -12, z], [x1, 12, z], [x0, 12, z]), dark) + stroke(line([lit, -12, z], [lit, 12, z]), edge, 2)
  let rivets = ''
  for (let y = -6; y < 8; y += 0.6) rivets += line([-13.25, y, z], [-13.25, y + 0.07, z]) + line([10.05, y, z], [10.05, y + 0.07, z])
  let chevrons = ''
  for (let i = 0; i < 9; i++) {
    const y = -5.6 + i * 0.62
    chevrons += shape([8.2, y, z], [9.6, y + 0.5, z], [9.6, y + 0.81, z], [8.2, y + 0.31, z])
  }
  const cable = (x0: number, x1: number, sag: number, width: number) =>
    `<path d="M${x0} -10C${x0 + (x1 - x0) * 0.25} ${sag} ${x0 + (x1 - x0) * 0.7} ${sag * 1.15} ${x1} -10" fill="none" stroke="${dark}" stroke-width="${width}"/>`
  return (
    cable(150, 1040, 150, 9) + cable(120, 820, 260, 5) + cable(1560, 2300, 210, 7) +
    post(-17, -12.8, -12.8) +
    post(8, 13, 8) +
    fill(shape([-17, 3.8, z], [-12.8, 3.8, z], [-10.9, 7, z], [-17, 7, z]), dark) +
    fill(shape([13, 3.4, z], [8, 3.4, z], [5.6, 7, z], [13, 7, z]), dark) +
    stroke(rivets, edge, 6, 'stroke-linecap="round"') +
    fill(chevrons, SODIUM, 'opacity=".32"')
  )
}

export function scene(): string {
  const [cx, cy] = project([0, 0, MOUTH])
  const r = (FOCAL * RADIUS) / MOUTH
  const stops = (...list: [number, string, number?][]) =>
    list.map(([offset, color, opacity = 1]) => `<stop offset="${offset}" stop-color="${color}" stop-opacity="${opacity}"/>`).join('')
  const glow = css(PALE)
  return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="bore-mouth"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath>
    <linearGradient id="bore-sky" x2="0" y2="1">${stops([0, '#cfd9cb'], [0.45, '#f2edd6'], [0.72, '#f6e6b8'])}</linearGradient>
    <linearGradient id="bore-floor" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${HORIZON + 190}" y2="${HEIGHT}">${stops([0, '#b9c6b6'], [0.22, '#6f8a84'], [0.6, '#26423f'], [1, '#0f1a1b'])}</linearGradient>
    <radialGradient id="bore-bloom" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="820">${stops([0, glow, 0.6], [0.3, glow, 0.34], [0.55, glow, 0.1], [1, glow, 0])}</radialGradient>
    <radialGradient id="bore-charge">${stops([0, SODIUM, 0.62], [0.45, SODIUM, 0.2], [1, SODIUM, 0])}</radialGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${css(INK)}"/>
  ${tunnel()}${daylight()}${floor()}${pipes()}
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bore-bloom)"/>
  ${bridge()}${crane()}${booth()}${platforms()}${foreground()}
</svg>`
}
