import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { automaticScale, barHeight, fittingScale, isScale } from '../../shared/scale'
import { loadProfile, changed } from '../../web/profile'
import { followScale, holdScale, remOf, watchScreen } from '../../web/scale'
import type { Store } from '../../web/store'

test('the automatic scale suits the screen after the system has scaled it', () => {
  const screens: [number, number, number][] = [
    [3840, 1600, 135], [1200, 1600, 115], [1600, 1200, 115], [2560, 1440, 125], [1920, 1080, 110], [1536, 864, 100], [1366, 768, 100],
    // 4K at 100%, 150% and 200%
    [3840, 2160, 160], [2560, 1440, 125], [1920, 1080, 110], [390, 844, 100], [360, 640, 100], [7680, 4320, 160]
  ]
  for (const [width, height, percent] of screens) assert.equal(automaticScale({ width, height }), percent, `${width} x ${height}`)
})

test('a window holds at least 320 by 360 of it, and never makes it smaller than usual', () => {
  assert.equal(fittingScale(200, { width: 1280, height: 800 }), 200)
  assert.equal(fittingScale(200, { width: 720, height: 500 }), 135)
  assert.equal(fittingScale(200, { width: 390, height: 844 }), 120)
  assert.equal(fittingScale(135, { width: 720, height: 540 }), 135)
  assert.equal(fittingScale(200, { width: 320, height: 240 }), 100)
  assert.equal(fittingScale(75, { width: 320, height: 240 }), 75)
  // With larger text from the browser each step takes more room.
  assert.equal(fittingScale(200, { width: 720, height: 500 }, 20), 110)
  for (let width = 320; width < 900; width += 7) for (let height = 360; height < 900; height += 7) {
    const factor = fittingScale(200, { width, height }) / 100
    assert(width / factor >= 320 && height / factor >= 360, `${width} x ${height} at ${factor}`)
  }
})

test('the bar ends on a whole pixel of every common screen', () => {
  assert.deepEqual([75, 100, 110, 135, 200].map(percent => barHeight(percent)), [36, 48, 52, 64, 96])
  for (let percent = 75; percent <= 200; percent += 5) for (const ratio of [1, 1.25, 1.5, 1.75, 2, 3]) assert(Number.isInteger(barHeight(percent) * ratio))
})

test('a stored scale is one that somebody can choose, and an older profile has none', () => {
  const held = (text: string) => ({ get: () => text }) as unknown as Store
  for (const good of [75, 100, 135, 200]) assert.equal(loadProfile(held(JSON.stringify({ scale: good }))).scale, good)
  for (const bad of [0, 70, 76, 205, 99.5, '100', null, true, [100], { a: 1 }]) {
    assert(!isScale(bad))
    assert.equal(loadProfile(held(JSON.stringify({ name: 'Noor', scale: bad }))).scale, undefined)
  }
  assert.equal(loadProfile(held('{"name":"Noor"}')).scale, undefined)
  // The way back leaves nothing behind, and the rest stays.
  const store = held('{"name":"Noor","theme":"dark","scale":150}')
  assert.deepEqual(JSON.parse(changed(store, profile => ({ ...profile, scale: 125 }))), { name: 'Noor', theme: 'dark', scale: 125 })
  assert.deepEqual(JSON.parse(changed(store, profile => ({ ...profile, scale: undefined }))), { name: 'Noor', theme: 'dark' })
})

/** As much of a window as the scale asks for. Its device mostly has a mouse, and somebody can touch it too. */
function screen(answers: Record<string, boolean> = { '(any-pointer: coarse)': true, '(any-pointer: fine)': true }) {
  const style = { fontSize: '', setProperty() {} }, root = Object.assign(new EventTarget(), { style, dataset: {} as DOMStringMap }), queries = new Map<string, EventTarget>()
  const page = Object.assign(new EventTarget(), {
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, screen: { width: 1536, height: 864 },
    setInterval, clearInterval,
    getComputedStyle: () => ({ fontSize: `${16 * (parseFloat(style.fontSize) || 100) / 100}px` }),
    matchMedia(query: string) {
      if (!queries.has(query)) queries.set(query, Object.defineProperty(new EventTarget(), 'matches', { get: () => !!answers[query] }))
      return queries.get(query)
    },
    document: { documentElement: root, activeElement: null, body: null, defaultView: null as unknown }
  })
  page.document.defaultView = page
  const point = (type: string, pointerType: string, movementX = 0) => page.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, pointerType, movementX, movementY: 0 }))
  const turn = (query: string, on: boolean) => { answers[query] = on; queries.get(query)!.dispatchEvent(new Event('change')) }
  return { page: page as unknown as Window, root, point, turn }
}

test('closing a guide only clears the timer in the document that opened it', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  Object.assign(globalThis, { window: screen().page })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window') })

  for (const replaced of [false, true]) {
    const { page } = screen()
    let cleared = 0
    page.clearInterval = id => { cleared++; clearInterval(id) }
    const stop = followScale(page, undefined)
    if (replaced) {
      Object.assign(page.document, { defaultView: null })
      Object.defineProperty(page, 'document', { get() { throw new Error('Other origin') } })
    }
    stop()
    assert.equal(cleared, replaced ? 0 : 1)
  }
})

test('a move to another screen without a resize or any other event reaches the lobby and its guide', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { page, root } = screen(), guide = screen()
  Object.assign(globalThis, { window: page })
  const views: number[] = []
  const stops = [followScale(page, undefined), watchScreen(page, () => views.push(remOf(page.document))), followScale(guide.page, undefined)]
  t.after(() => { stops.forEach(stop => stop()); Reflect.deleteProperty(globalThis, 'window') })

  Object.assign(page.screen, { width: 3840, height: 1600 })
  t.mock.timers.tick(1000)
  assert.equal(root.style.fontSize, '135%')
  assert.deepEqual(views, [21.6])
  const release = holdScale()
  try {
    Object.assign(guide.page.screen, { width: 1200, height: 1600 })
    Object.assign(page.screen, { width: 1920, height: 1080 })
    t.mock.timers.tick(2000)
    assert.equal(guide.root.style.fontSize, '115%')
    assert.equal(root.style.fontSize, '135%')
    assert.equal(views.length, 1)
  } finally { release() }
  assert.equal(root.style.fontSize, '110%')
  Object.assign(page.document, { hidden: true })
  Object.assign(page.screen, { width: 1536, height: 864 })
  t.mock.timers.tick(2000)
  assert.equal(views.length, 2)
  Object.assign(page.document, { hidden: false })
  t.mock.timers.tick(3000)
  assert.deepEqual(views, [21.6, 17.6, 16])
  stops.splice(0).forEach(stop => stop())
  Object.assign(page.screen, { width: 3840, height: 1600 })
  t.mock.timers.tick(2000)
  assert.equal(root.style.fontSize, '100%')
  assert.equal(views.length, 3)
})

test('a scale chosen elsewhere during a game counts for everyone who measures the window after it', t => {
  const { page } = screen()
  Object.assign(globalThis, { window: page })
  const seen: number[] = [], look = () => { seen.push(remOf(page.document)) }
  let stops = [followScale(page, 100), watchScreen(page, look)]
  t.after(() => { stops.forEach(stop => stop()); Reflect.deleteProperty(globalThis, 'window') })
  const release = holdScale()
  // As the page does it: the last ones stop, and the new ones look at once.
  stops.forEach(stop => stop())
  stops = [followScale(page, 150), watchScreen(page, look)]
  look()
  assert.deepEqual(seen, [16], 'nothing moves during a game')
  release()
  assert.deepEqual(seen, [16, 24])
  stops.forEach(stop => stop())
  holdScale()()
  assert.equal(seen.length, 2, 'who stopped hears nothing')
})

test('a finger and a mouse count in every window, whichever of them they were in', t => {
  mock.timers.enable({ apis: ['setTimeout'] })
  Object.assign(globalThis, { window: null })
  const lobby = screen(), guide = screen(), both = [lobby, guide], stops = both.map(({ page }) => followScale(page, 75))
  t.after(() => { stops.forEach(stop => stop()); mock.timers.reset(); Reflect.deleteProperty(globalThis, 'window') })
  const rooms = () => both.map(({ root }) => 'finger' in root.dataset)
  lobby.point('pointerdown', 'touch')
  lobby.point('pointerup', 'touch')
  mock.timers.tick(150)
  assert.deepEqual(rooms(), [true, true])
  guide.point('pointermove', 'mouse', 3)
  assert.deepEqual(rooms(), [false, false])
  lobby.point('pointermove', 'mouse', 3)
  assert.deepEqual(rooms(), [false, false])
  // Nothing changes its size under a press, also when another window is in use.
  lobby.point('pointerdown', 'mouse')
  guide.point('pointerdown', 'touch')
  guide.point('pointerup', 'touch')
  mock.timers.tick(150)
  assert.deepEqual(rooms(), [false, true])
  lobby.point('pointerup', 'mouse')
  mock.timers.tick(150)
  assert.deepEqual(rooms(), [true, true])
  stops[1]!()
  lobby.point('pointermove', 'mouse', 3)
  assert.deepEqual(rooms(), [false, true], 'a closed window hears nothing')
})

test('controls have room for a finger from its first press until a mouse is back', t => {
  mock.timers.enable({ apis: ['setTimeout'] })
  Object.assign(globalThis, { window: null })
  const { page, root, point, turn } = screen(), stop = followScale(page, 75), room = () => 'finger' in root.dataset
  t.after(() => { stop(); mock.timers.reset(); Reflect.deleteProperty(globalThis, 'window') })
  assert.deepEqual([room(), 'touch' in root.dataset], [false, true], 'a mouse keeps its dense page')
  point('pointerdown', 'touch')
  point('pointerup', 'touch')
  assert.equal(room(), false, 'nothing moves before the click')
  mock.timers.tick(150)
  assert.equal(room(), true)
  point('pointermove', 'mouse')
  assert.equal(room(), true, 'a mouse that stands still is not in use')
  point('pointermove', 'mouse', 3)
  assert.equal(room(), false)
  // A screen that comes off its keyboard.
  turn('(pointer: coarse)', true)
  assert.equal(room(), true)
  point('pointerdown', 'mouse')
  point('pointerup', 'mouse')
  mock.timers.tick(150)
  assert.equal(room(), false)
  turn('(pointer: coarse)', false)
  // A phone has nothing else, whatever its browser says about a press.
  const phone = screen({ '(any-pointer: coarse)': true, '(pointer: coarse)': true }), end = followScale(phone.page, 75)
  phone.point('pointermove', 'mouse', 3)
  phone.point('pointerdown', 'mouse')
  phone.point('pointerup', 'mouse')
  mock.timers.tick(150)
  assert.equal('finger' in phone.root.dataset, true)
  end()
})
