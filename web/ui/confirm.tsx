import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Button } from './controls'
import type { IconName } from './icons'

let withdraw = () => {}

/** The first press asks, the second acts. Escape, a press or focus elsewhere, another question or a moment of rest withdraws it. */
export function Confirm({ ask, onConfirm, children, icon, kind, label, hint, disabled }: {
  ask: string; onConfirm: () => void; children?: ComponentChildren; icon?: IconName; kind?: 'plain' | 'quiet'; label?: string; hint?: string; disabled?: boolean
}) {
  const [asking, setAsking] = useState(false)
  const button = useRef<HTMLElement | null>(null)
  // A withdrawn question can stay in view for the rest of a press. It no longer acts from the moment this is false.
  const open = useRef(false)
  const rushed = useRef(false)
  const room = useRef(0)
  if (asking && disabled) setAsking(false)
  useLayoutEffect(() => {
    if (!asking) return
    const node = button.current!
    node.style.minWidth = `${room.current}px`
    const began = performance.now()
    const presses = new Set<number>(), space = -1
    let late = false, here = false
    // The press on this button that was still held when the time ran out. Only its release can act after that.
    let owed: number | undefined
    let settling: ReturnType<typeof setTimeout> | undefined
    const forget = () => { open.current = false; setAsking(false) }
    // The shorter label moves its neighbours, so a press that has begun reaches its button first.
    const close = () => {
      open.current = false
      owed = undefined
      if (!presses.size && !settling) forget()
    }
    const rest = setTimeout(() => {
      late = true
      if (!here || !presses.size && !settling) return close()
      if (!open.current || !presses.size) return
      open.current = false
      owed = [...presses].at(-1)
    }, 4000)
    // A release over the game never arrives here.
    const limit = setTimeout(forget, 9000)
    const press = (id: number, target: EventTarget | null) => {
      clearTimeout(settling)
      settling = undefined
      presses.add(id)
      here = !!button.current?.contains(target as Node)
      if (late || !here) close()
    }
    // A touch clicks a moment after its release.
    const release = (id: number) => {
      clearTimeout(settling)
      presses.delete(id)
      if (id === owed) open.current = true
      settling = setTimeout(() => {
        settling = undefined
        rushed.current = false
        if (late || !open.current) close()
      }, 100)
    }
    const listeners = new AbortController(), options = { capture: true, signal: listeners.signal }
    // What was measured for it belongs to the old window.
    window.addEventListener('resize', () => { node.style.minWidth = '' }, options)
    window.addEventListener('pointerdown', event => {
      rushed.current = event.pointerType === 'touch' && performance.now() - began < 500
      press(event.pointerId, event.target)
    }, options)
    window.addEventListener('pointerup', event => release(event.pointerId), options)
    window.addEventListener('pointercancel', event => release(event.pointerId), options)
    window.addEventListener('keydown', event => {
      rushed.current = false
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (event.key === ' ' && !event.repeat) press(space, event.target)
    }, options)
    // Space clicks when it is let go.
    window.addEventListener('keyup', event => { if (event.key === ' ') release(space) }, options)
    // Safari gives a clicked button no focus, or gives it to a panel around it. So listen everywhere.
    window.addEventListener('focusin', event => { if (!(event.target as Node).contains(button.current)) close() }, options)
    window.addEventListener('blur', event => { if (event.target === window) forget() }, options)
    return () => {
      for (const timer of [rest, limit, settling]) clearTimeout(timer)
      node.style.minWidth = ''
      listeners.abort()
    }
  }, [asking])
  return (
    <Button kind={kind} icon={icon} disabled={disabled} label={asking ? undefined : label} hint={asking ? undefined : hint} class={asking ? 'asking' : ''}
      onClick={event => {
        // Nobody read the question between the two clicks of a double-click, two quick taps, or while holding Enter.
        if (event.detail > 1) return
        if (asking) {
          if (rushed.current) return
          const answered = open.current
          // One answer acts once, also when the button stays.
          open.current = false
          setAsking(false)
          return answered ? onConfirm() : undefined
        }
        button.current = event.currentTarget as HTMLElement
        room.current = roomFor(button.current)
        withdraw()
        withdraw = () => { open.current = false; setAsking(false) }
        open.current = true
        rushed.current = false
        setAsking(true)
      }}>
      {asking ? ask : children}
    </Button>
  )
}

/** In a narrow window Invite makes way for the question. The question takes all of that room, so nothing beside or above it moves. */
function roomFor(node: HTMLElement): number {
  const own = node.getBoundingClientRect(), row = node.parentElement!
  const invite = row.querySelector('.to-invite')?.getBoundingClientRect()
  return own.width + (invite?.width && invite.top === own.top ? invite.width + parseFloat(getComputedStyle(row).columnGap) : 0)
}
