import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'

const quiet = ['blur', 'focus', 'focusout', 'focusin', 'change']

/** Puts a part in another place as it is, with what somebody opened or typed in it. Without `moveBefore` the browser takes the keyboard away for a moment, of which the part hears nothing. */
function put(part: HTMLElement, place: HTMLElement) {
  if (part.parentElement === place) return
  const at = part.contains(document.activeElement) ? document.activeElement as HTMLElement : null, keys = at?.matches(':focus-visible')
  if ('moveBefore' in place && place.isConnected) (place as { moveBefore(node: Node, before: null): void }).moveBefore(part, null)
  else {
    const field = at instanceof HTMLInputElement && at.selectionStart !== null ? at : null
    const { selectionStart = null, selectionEnd = null } = field ?? {}
    const hush = (event: Event) => event.stopImmediatePropagation()
    for (const name of quiet) window.addEventListener(name, hush, true)
    place.append(part)
    at?.focus({ preventScroll: true })
    for (const name of quiet) window.removeEventListener(name, hush, true)
    field?.setSelectionRange(selectionStart, selectionEnd)
    // The move ends the drag of a slider, and nothing says so any more. It counts as far as it came.
    if (at?.matches('[type=range]')) at.dispatchEvent(new Event('change', { bubbles: true }))
  }
  // With the keyboard it comes into view. A hand on the mouse keeps the page where it is.
  if (keys) at!.scrollIntoView({ block: 'nearest' })
}

/** The parts of a party or an open server. In a wide page they stand in three columns, with the settings below the players, and the keyboard goes down each column in turn.
    Otherwise the players come right below the map, and the settings last. The queue and the settings move between two places, and everything in them stays as it is. */
export function Columns({ main, top, board, queue, side, setup }: Record<'top' | 'board' | 'queue' | 'side' | 'setup', ComponentChildren> & { main: string }) {
  const mark = useRef<HTMLElement>(null), next = useRef<HTMLDivElement>(null), rules = useRef<HTMLDivElement>(null)
  const wideNext = useRef<HTMLDivElement>(null), wideRules = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const narrowNext = next.current!.parentElement!, narrowRules = rules.current!.parentElement!
    // The styles decide what is wide, and give the mark a width then.
    const look = () => {
      const wide = mark.current!.offsetWidth > 0
      put(next.current!, wide ? wideNext.current! : narrowNext)
      put(rules.current!, wide ? wideRules.current! : narrowRules)
    }
    look()
    const watch = new ResizeObserver(look)
    watch.observe(mark.current!)
    return () => watch.disconnect()
  }, [])
  return (
    <div class="columns">
      <i ref={mark} class="wide-mark" aria-hidden="true" />
      <div class={main}>
        {top}
        <div ref={wideNext} class="as-is" />
        <div class="places-and-setup">{board}<div ref={wideRules} class="as-is" /></div>
        <div class="as-is"><div ref={next} class="as-is">{queue}</div></div>
      </div>
      <div class="side">
        {side}
        <div class="as-is"><div ref={rules} class="as-is">{setup}</div></div>
      </div>
    </div>
  )
}
