import { connect, type GameSession } from 'gamelobby-sdk'
import { bell, marker, strikeMark, type Pen } from './draw'
import { bellCount, decodeSnapshot, encodeStrike, type Snapshot } from './protocol'

/** What a map adds to the shared game: its colours and everything behind the bells. */
export interface MapView {
  colour(session: GameSession, playerId: string): string
  /** The visible area is width by height stage units, with 0, 0 in the centre. */
  background(pen: Pen, scene: Scene): void
}
export interface Scene {
  session: GameSession
  snapshot: Snapshot
  layout: [x: number, y: number][]
  /** Counts down smoothly between snapshots. */
  secondsLeft: number
  /** Seconds since the previous frame. */
  step: number
  width: number
  height: number
}

// The core loads first and publishes this function. The chosen map calls it.
declare global {
  var openGarden: (view: MapView) => void
}
globalThis.openGarden = view => { void play(view) }

async function play(view: MapView) {
  const session = await connect()
  try {
    // dist/maps/<map>/layout.json. Only players of this map download it.
    const layout = JSON.parse(new TextDecoder().decode(await session.asset('map', 'layout.json')))
    if (layout.length !== bellCount) throw new Error('A layout needs ' + bellCount + ' bells')
    run(session, view, layout)
    session.ready()
  } catch {
    session.failed()
  }
}

function run(session: GameSession, view: MapView, layout: Scene['layout']) {
  const canvas = document.querySelector('canvas')!
  const pen = canvas.getContext('2d')!
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const me = session.match.players.find(player => player.id === session.selfId)!
  let snapshot: Snapshot = { turn: 0, glowing: -1, secondsLeft: null, scores: {}, wait: {} }
  let received = 0
  let struck = -Infinity
  let playing = false
  let aim = 0

  session.onStart(() => { playing = true })
  session.onMessage((_, bytes) => {
    const previous = snapshot.strike?.number
    snapshot = decodeSnapshot(bytes)
    received = performance.now()
    if (snapshot.strike?.number !== previous) struck = received
    describe()
  })

  // The canvas has no text of its own, so tell assistive technology what it shows.
  function describe() {
    canvas.setAttribute('aria-label',
      `Bell ${snapshot.glowing + 1} of ${bellCount} is glowing. You are at bell ${aim + 1}.`)
  }

  // Moving is local and instant. Ringing is a request. The authority decides if it counts.
  const actions: Record<string, () => void> = {
    previous() { aim = (aim + bellCount - 1) % bellCount },
    next() { aim = (aim + 1) % bellCount },
    ring() { session.send(encodeStrike(snapshot.turn, aim)) }
  }
  function press(code: string) {
    // Read the bindings on every press, so a change in Preferences works at once.
    const action = Object.keys(actions).find(id => session.localSettings[id] === code)
    if (!action || !playing || snapshot.glowing < 0) return false
    actions[action]()
    describe()
    return true
  }
  addEventListener('keydown', event => {
    if (event.repeat ? Object.values(session.localSettings).includes(event.code) : press(event.code)) event.preventDefault()
  })
  addEventListener('pointerdown', event => { press('Mouse' + event.button) })
  addEventListener('contextmenu', event => event.preventDefault())
  addEventListener('wheel', event => {
    if (event.deltaY) press(event.deltaY < 0 ? 'WheelUp' : 'WheelDown')
  })

  let last = performance.now()
  function frame(time: number) {
    // Fit the stage to the window at any size and pixel density.
    const { clientWidth, clientHeight } = canvas
    const width = Math.round(clientWidth * devicePixelRatio)
    const height = Math.round(clientHeight * devicePixelRatio)
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
    const scale = Math.min(width / 1000, height / 800)
    if (scale > 0) {
      pen.setTransform(scale, 0, 0, scale, width / 2, height / 2)
      const secondsLeft = Math.max(0, (snapshot.secondsLeft ?? 0) - (time - received) / 1000)
      const step = Math.min(0.1, Math.max(0, time - last) / 1000)
      view.background(pen, { session, snapshot, layout, secondsLeft, step, width: width / scale, height: height / scale })
      bells(time)
    }
    last = time
    requestAnimationFrame(frame)
  }

  function bells(time: number) {
    const { strike, glowing } = snapshot
    const age = Math.max(0, time - struck) / 1000
    // The last strike can belong to someone else while we are still waiting.
    const waiting = snapshot.wait[me.id] > Math.max(0, time - received) / 1000
    layout.forEach(([x, y], index) => {
      const rung = strike?.bell === index && age < 1.5
      const swing = rung && strike.hit && !still.matches ? Math.sin(age * 13) * Math.exp(-age * 3) * 0.4 : 0
      const pulse = still.matches ? 0 : Math.sin(time / 180)
      pen.save()
      pen.translate(x, y)
      bell(pen, { glowing: index === glowing, aimed: index === aim, swing, pulse })
      if (rung && age < 0.5) strikeMark(pen, strike.hit, age * 2, view.colour(session, strike.player))
      if (index === aim) {
        pen.globalAlpha = waiting ? 0.35 : 1
        marker(pen, me.settings.marker, 0, 104, 18, view.colour(session, me.id))
      }
      pen.restore()
    })
  }
  requestAnimationFrame(frame)
}
