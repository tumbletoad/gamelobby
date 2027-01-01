import { connect, type GameSession, type Team } from 'gamelobby-sdk'
import { decodeSnapshot, encodePass, positions, type Snapshot } from './protocol'
import type { Kit } from './athlete'
import { depth, drawTeam } from './draw'

export interface Scene {
  session: GameSession
  snapshot: Snapshot
  layout: [x: number, y: number][]
  kit: Kit
  teams: Team[]
  aim: number
  secondsLeft: number
  wait: number
  time: number
  sincePass: number
  still: boolean
  width: number
  height: number
}
export type MapView = (pen: CanvasRenderingContext2D, scene: Scene) => void

declare global {
  var openMatch: (view: MapView, kit: Kit, teams?: Team[]) => void
}

// The selected map provides its own pitch and scoreboard.
globalThis.openMatch = (view, kit, teams = []) => { void play(view, kit, teams) }

async function play(view: MapView, kit: Kit, teams: Team[]) {
  const session = await connect()
  try {
    const layout = JSON.parse(new TextDecoder().decode(await session.asset('map', 'layout.json')))
    if (!Array.isArray(layout) || layout.length !== positions ||
        !layout.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) {
      throw new Error('A formation needs six pairs of coordinates')
    }
    run(session, view, layout, kit, teams)
    session.ready()
  } catch {
    session.failed()
  }
}

function run(session: GameSession, view: MapView, layout: Scene['layout'], kit: Kit, teams: Team[]) {
  const canvas = document.querySelector('canvas')!
  const pen = canvas.getContext('2d')
  if (!pen) throw new Error('Canvas unavailable')
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  let snapshot: Snapshot | undefined
  let pending: Snapshot | undefined
  let received = 0
  let passed = -Infinity
  let playing = false
  let aim = 0

  function describe() {
    if (!snapshot) return
    canvas.setAttribute('aria-label',
      `Open player ${snapshot.target + 1} of ${positions}. Aiming at ${aim + 1}. Ball with ${snapshot.holder + 1}.`)
  }
  session.onStart(() => { playing = true })
  session.onMessage((_, bytes) => {
    pending = decodeSnapshot(bytes)
    received = performance.now()
  })

  // Selection is immediate. The host decides whether a pass counts.
  function pass() {
    if (playing && snapshot) session.send(encodePass(snapshot.turn, aim))
  }
  const actions: Record<string, () => void> = {
    previous() { aim = (aim + positions - 1) % positions },
    next() { aim = (aim + 1) % positions },
    pass
  }
  function press(code: string) {
    const action = Object.keys(actions).find(id => session.localSettings[id] === code)
    if (!action || !playing || !snapshot) return false
    actions[action]()
    describe()
    return true
  }
  addEventListener('keydown', event => {
    if (event.repeat ? Object.values(session.localSettings).includes(event.code) : press(event.code)) event.preventDefault()
  })
  addEventListener('contextmenu', event => event.preventDefault())
  addEventListener('wheel', event => {
    if (event.deltaY) press(event.deltaY < 0 ? 'WheelUp' : 'WheelDown')
  })

  // Map a tap back to the same stage coordinates used for drawing.
  const scale = (w: number, h: number) => Math.min(w / 1100, h / 760)
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || !playing || !snapshot) return
    if (event.pointerType === 'mouse' && press('Mouse' + event.button)) return
    if (event.button !== 0) return
    const box = canvas.getBoundingClientRect()
    const x = (event.clientX - box.left - box.width / 2) / scale(box.width, box.height)
    const y = (event.clientY - box.top - box.height / 2) / scale(box.width, box.height)
    // A formation point is at a player's feet. Include their shirt, head and call for the ball.
    const { target } = snapshot
    const distances = layout.map(([px, py], index) => {
      const dx = (x - px) / depth(py), dy = (y - py) / depth(py)
      if (index === target) {
        if (Math.abs(dx + 8) <= 52 && dy >= -260 && dy <= -165) return 0
        if (Math.hypot(dx - 58, dy + 168) <= 34) return 0 // waving hand and forearm
      }
      return Math.hypot(dx, dy - Math.max(-118, Math.min(0, dy)))
    })
    const nearest = Math.min(...distances)
    if (nearest > 74) return
    aim = distances.indexOf(nearest)
    describe()
    pass()
  })

  requestAnimationFrame(function frame(time) {
    requestAnimationFrame(frame)
    if (!playing) return
    const width = Math.round(canvas.clientWidth * devicePixelRatio)
    const height = Math.round(canvas.clientHeight * devicePixelRatio)
    const zoom = scale(width, height)
    if (!zoom) return
    // Input stays on the visible turn until we can paint the next one.
    if (pending) {
      if (snapshot && pending.pass?.number !== snapshot.pass?.number) passed = time
      snapshot = pending
      pending = undefined
      describe()
    }
    if (!snapshot) return
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
    pen.setTransform(zoom, 0, 0, zoom, width / 2, height / 2)

    // Interpolate the clocks between host updates. Never advance the score locally.
    const elapsed = Math.max(0, time - received) / 1000
    const scene = {
      session, snapshot, layout, aim, kit, teams, time: time / 1000, sincePass: Math.max(0, time - passed) / 1000,
      secondsLeft: Math.max(0, (snapshot.secondsLeft ?? 0) - elapsed),
      wait: Math.max(0, snapshot.wait[session.selfId] - elapsed), still: still.matches,
      width: width / zoom, height: height / zoom
    }
    view(pen, scene)
    drawTeam(pen, scene)
  })
}
