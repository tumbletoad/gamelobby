import type { RefObject } from 'preact'
import { useLayoutEffect } from 'preact/hooks'
import { remOf } from '../scale'

/** The parts and entries of a guide, and the parts of the page of a game. They are the same ones at every width. */
export const places = (page: ParentNode) => [...page.querySelectorAll('.parts > div, .this-map > section, .parts li, .game-page > *, .game-page .map')]
/** The last one that begins at the top or above it. The first one is the start. */
export function placeIn(reading: Element) {
  // A part keeps this distance when the player jumps to it.
  const edge = reading.getBoundingClientRect().top + remOf(reading.ownerDocument)
  return Math.max(0, places(reading).filter(node => node.getBoundingClientRect().top <= edge + 1).length - 1)
}

/** What stands at the top, and how far the player is in it. Nothing at the start. */
interface Spot { place: number; into: number }
function spotIn(reading: Element): Spot | undefined {
  if (reading.scrollTop <= 0) return
  const place = placeIn(reading), box = places(reading)[place]?.getBoundingClientRect()
  return box && { place, into: (reading.getBoundingClientRect().top - box.top) / (box.height || 1) }
}
function toSpot(reading: Element, { place, into }: Spot) {
  const box = places(reading)[place]?.getBoundingClientRect()
  if (box) reading.scrollTop += box.top + into * box.height - reading.getBoundingClientRect().top
}

interface Memory { spot?: Spot; /** The control that had the keyboard last. Its place counts when its words changed. */ focus?: { name: string; index: number } }
const kept = new Map<string, Memory>()
/** Only what stands in its place from the same moment on can take this over, such as the guide beside a round that begins. */
let left: Memory & { key: string; keyboard: boolean } | null = null

const controls = (pane: Element) => [...pane.querySelectorAll<HTMLElement>('button, [tabindex]')]
const nameOf = (control: Element) => control.getAttribute('aria-label') ?? control.textContent ?? ''
const scrollerIn = (pane: HTMLElement) => pane.querySelector<HTMLElement>('.reading') ?? pane

/** Keeps the place of whoever reads, also when the text gets another width. Without `remember` it only goes on where something else left off. */
export function useReading(box: RefObject<HTMLElement | null>, key: string, remember = true) {
  useLayoutEffect(() => {
    const pane = box.current!, reading = scrollerIn(pane)
    const { spot, focus }: Memory = (left?.key === key ? left : remember && kept.get(key)) || {}, memory: Memory = { spot, focus }
    if (remember) kept.set(key, memory)
    let width = reading.clientWidth, placed: number | null = null
    function settle() {
      if (!memory.spot) return
      toSpot(reading, memory.spot)
      placed = reading.scrollTop
    }
    settle()
    // Whoever had the keyboard there has it here.
    if (left?.key === key && left.keyboard) resume(pane, memory)
    const save = () => { if (reading.clientWidth === width) memory.spot = spotIn(reading) }
    function scrolled() {
      // A move of our own is no new place. Many of them in a row would drift.
      const own = reading.scrollTop === placed
      placed = null
      if (!own) save()
    }
    function focused({ target }: FocusEvent) {
      const index = controls(pane).indexOf(target as HTMLElement)
      if (index >= 0) memory.focus = { index, name: nameOf(target as Element) }
    }
    const watch = new ResizeObserver(() => {
      if (reading.clientWidth === width) return
      width = reading.clientWidth
      settle()
    })
    watch.observe(reading)
    reading.addEventListener('scroll', scrolled, { passive: true })
    pane.addEventListener('focusin', focused)
    return () => {
      watch.disconnect()
      reading.removeEventListener('scroll', scrolled)
      pane.removeEventListener('focusin', focused)
      save()
      left = { ...memory, key, keyboard: pane.contains(document.activeElement) }
      queueMicrotask(() => { left = null })
    }
  }, [key])
}

/** Whether what just came into view goes on for someone whose keyboard was elsewhere. */
export const readOnly = () => !!left && !left.keyboard

/** Forgets what has no tab any more. */
export function forget(keys: string[]) {
  for (const key of kept.keys()) if (!keys.includes(key)) kept.delete(key)
}

/** Gives the keyboard to what had it last in there, or to the text itself. */
export const enter = (pane: HTMLElement, key: string) => resume(pane, kept.get(key))
/** Where the control with this name is now. A button and the part it leads to can share one, so the closest to its old place counts. */
export function whereNow(names: string[], { name, index }: { name: string; index: number }): number {
  const found = names.flatMap((other, at) => other === name ? [at] : [])
  return found.length ? found.reduce((best, at) => Math.abs(at - index) < Math.abs(best - index) ? at : best) : index
}
function resume(pane: HTMLElement, { focus }: Memory = {}) {
  const all = controls(pane), last = focus && all[whereNow(all.map(nameOf), focus)]
  if (last && !last.matches(':disabled')) last.focus({ preventScroll: true })
  if (!last || document.activeElement !== last) scrollerIn(pane).focus({ preventScroll: true })
}
