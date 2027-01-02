import { automaticScale, barHeight, fittingScale } from '../shared/scale'

/** Also where a mouse is in use now. Somebody can go on with a finger during a game, and then the bar above it cannot grow. Everything else follows `followFinger`. */
const touchable = '(any-pointer: coarse)'

/** What the browser gives plain text, in pixels. Somebody can have chosen more than the usual 16. */
function textSize(page: Window): number {
  const root = page.document.documentElement
  return parseFloat(page.getComputedStyle(root).fontSize) * 100 / (parseFloat(root.style.fontSize) || 100)
}

/** The length of 1rem in a page, in pixels. */
export const remOf = (page: Document) => parseFloat(page.defaultView!.getComputedStyle(page.documentElement).fontSize)

/** The size of the window in rem, which is what decides what fits. */
export function roomIn(page: Document): { width: number; height: number } {
  const { width, height } = page.body.getBoundingClientRect(), rem = remOf(page)
  return { width: width / rem, height: height / rem }
}

/** What a window shows when nothing or this many percent is chosen. Wanted is more than that when the window has no room for it. */
export function scaleIn(page: Window, chosen: number | undefined) {
  const wanted = chosen ?? automaticScale(page.screen)
  return { wanted, shown: fittingScale(wanted, { width: page.innerWidth, height: page.innerHeight }, textSize(page)) }
}

/** Who looks at the size of this window. All of them look again when a game lets go of it. */
const watching = new Set<() => void>()

/** Hears when a window or its screen changes, also when it moves to another screen without a change of its own size. Returns how to stop. */
export function watchScreen(page: Window, changed: () => void): () => void {
  const watch = new AbortController(), { signal } = watch
  function arm() {
    const { width, height } = page.screen
    // Each of these speaks up once its answer changes, so it then asks about the new screen.
    const queries = [`(device-width: ${width}px)`, `(device-height: ${height}px)`, `(resolution: ${page.devicePixelRatio}dppx)`, touchable].map(query => page.matchMedia(query))
    const again = new AbortController()
    for (const query of queries) query.addEventListener('change', () => {
      if (again.signal.aborted) return
      again.abort()
      arm()
      changed()
    }, { signal: AbortSignal.any([signal, again.signal]) })
  }
  arm()
  page.addEventListener('resize', changed, { signal })
  // Chromium tells about another screen here, but only a page it calls secure.
  ;(page.screen as Partial<EventTarget>).addEventListener?.('change', changed, { signal })
  // Whoever dragged the window to another screen comes back into the page with the mouse.
  page.document.documentElement.addEventListener('pointerenter', changed, { signal })
  if (page === window) {
    watching.add(changed)
    signal.addEventListener('abort', () => watching.delete(changed))
  }
  return () => watch.abort()
}

/** A game in this window. Its frame starts below the bar, so another scale would give a running game another size. */
let held = false
/** Keeps the scale of this window as it is until the returned function runs. Other windows go on. */
export function holdScale(): () => void {
  held = true
  return () => {
    held = false
    for (const look of [...watching]) look()
  }
}

/** The lowest bar that holds a button for a finger. */
const fingerBar = 48

/** Whether somebody who looks at the window sees this up to its top and its bottom. */
function inSight(part: Element): boolean {
  const { left, top, right, bottom } = part.getBoundingClientRect()
  return [top + 1, bottom - 1].every(y => part.contains(part.ownerDocument.elementFromPoint((left + right) / 2, y)))
}

/** Keeps a window at the chosen scale, or at what suits its screen. `bar` hears the height of the bar at the top. Returns how to stop. */
export function followScale(page: Window, chosen: number | undefined, bar?: (height: number) => void): () => void {
  const doc = page.document
  const { style, dataset } = doc.documentElement
  let screenWidth: number, screenHeight: number
  function fit() {
    if (held && page === window) return
    screenWidth = page.screen.width
    screenHeight = page.screen.height
    const { shown } = scaleIn(page, chosen), touch = page.matchMedia(touchable).matches
    const height = Math.max(barHeight(shown, textSize(page)), touch ? fingerBar : 0)
    const at = page.document.activeElement, focused = at?.closest('label') ?? at
    const follows = style.fontSize !== `${shown}%` && !!focused && focused !== page.document.body && inSight(focused)
    // In percent, so a larger text size of the browser counts too.
    style.fontSize = `${shown}%`
    style.setProperty('--bar', `${height}px`)
    // The buttons of the match bar follow this, so they always fit in it.
    if (touch) dataset.touch = ''
    else delete dataset.touch
    bar?.(height)
    // The menu can have moved and another part can scroll now.
    if (follows) focused.scrollIntoView({ block: 'nearest' })
  }
  fit()
  const stops = [watchScreen(page, fit), followFinger(page)]
  // A move between monitors can leave the viewport unchanged and deliver no
  // screen or media query event. Only remeasure the page if its screen moved.
  const timer = page.setInterval(() => {
    if (doc.defaultView !== page || doc.hidden || (held && page === window)) return
    if (page.screen.width === screenWidth && page.screen.height === screenHeight) return
    if (page === window) {
      for (const look of [...watching]) look()
    } else fit()
  }, 1000)
  // After a guide navigates, the same WindowProxy can point at another site
  // with its own timers. The old document owns this one.
  stops.push(() => { if (doc.defaultView === page) page.clearInterval(timer) })
  return () => stops.forEach(stop => stop())
}

/** Whether a finger pressed last, in any window of this page. Until somebody presses, the device says what it mostly has. */
let finger: boolean | undefined
/** How each window shows that. One pointer goes from window to window, so all of them follow. */
const rooms = new Set<() => void>()
const showFinger = () => { for (const show of rooms) show() }
/** A touch clicks a moment after its release. */
const click = 150

/** Gives controls the room that a finger needs while one is in use, and leaves a mouse its dense page. The styles ask for `data-finger`, never for (pointer: coarse),
 *  because that is about the device. Nothing changes its size under a press. */
function followFinger(page: Window): () => void {
  const stop = new AbortController(), options = { capture: true, passive: true, signal: stop.signal }, { dataset } = page.document.documentElement
  const mostly = page.matchMedia('(pointer: coarse)'), down = new Set<number>()
  // Where nothing else than a finger is possible, a browser can still call a press one of a mouse.
  const only = () => mostly.matches && !page.matchMedia('(any-pointer: fine)').matches
  let rest: ReturnType<typeof setTimeout> | undefined
  function show() {
    if (down.size) return
    if (finger ?? mostly.matches) dataset.finger = ''
    else delete dataset.finger
  }
  page.addEventListener('pointerdown', ({ pointerId, pointerType }) => {
    clearTimeout(rest)
    down.add(pointerId)
    finger = pointerType === 'touch' || only()
  }, options)
  for (const end of ['pointerup', 'pointercancel'] as const) page.addEventListener(end, ({ pointerId }) => {
    down.delete(pointerId)
    clearTimeout(rest)
    if (!down.size) rest = setTimeout(showFinger, click)
  }, options)
  // A mouse that moves is back before its first press. Chromium also tells of one that stands still while the page moves under it.
  page.addEventListener('pointermove', ({ pointerType, movementX, movementY }) => {
    if (pointerType !== 'mouse' || down.size || !movementX && !movementY || !(finger ?? mostly.matches) || only()) return
    clearTimeout(rest)
    finger = false
    showFinger()
  }, options)
  mostly.addEventListener('change', () => {
    finger = undefined
    showFinger()
  }, options)
  rooms.add(show)
  show()
  return () => {
    rooms.delete(show)
    clearTimeout(rest)
    stop.abort()
  }
}
