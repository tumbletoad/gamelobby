import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Button } from './controls'
import type { IconName } from './icons'

let withdraw = () => {}

/** The first press asks, the second acts. Escape, a press or focus elsewhere, another question or a moment of rest withdraws it. */
export function Confirm({ ask, onConfirm, children, icon, kind, label, disabled }: {
  ask: string; onConfirm: () => void; children?: ComponentChildren; icon?: IconName; kind?: 'plain' | 'quiet'; label?: string; disabled?: boolean
}) {
  const [asking, setAsking] = useState(false)
  const button = useRef<HTMLElement | null>(null)
  if (asking && disabled) setAsking(false)
  useLayoutEffect(() => {
    if (!asking) return
    const forget = () => setAsking(false)
    let pressed = false
    // The shorter label moves its neighbours. A press on one of them has to reach it first, also when time runs out meanwhile.
    let timer = setTimeout(() => { if (pressed) timer = setTimeout(forget, 1000); else forget() }, 4000)
    // Safari gives a clicked button no focus, or gives it to a panel around it. So listen everywhere.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      forget()
    }
    const press = ({ target }: PointerEvent) => { pressed = !button.current?.contains(target as Node) }
    const release = () => { if (pressed) setTimeout(forget) }
    const moved = ({ target }: FocusEvent) => { if (!pressed && !(target as Node).contains(button.current)) forget() }
    const listeners = new AbortController(), { signal } = listeners
    window.addEventListener('keydown', escape, { capture: true, signal })
    window.addEventListener('focusin', moved, { signal })
    window.addEventListener('pointerdown', press, { capture: true, signal })
    window.addEventListener('pointerup', release, { capture: true, signal })
    window.addEventListener('pointercancel', release, { capture: true, signal })
    window.addEventListener('blur', forget, { signal })
    return () => { clearTimeout(timer); listeners.abort() }
  }, [asking])
  return (
    <Button kind={kind} icon={icon} disabled={disabled} label={asking ? undefined : label} class={asking ? 'asking' : ''}
      onClick={event => {
        // Nobody read the question between the two clicks of a double-click, or while holding Enter.
        if (event.detail > 1) return
        if (asking) return onConfirm()
        button.current = event.currentTarget as HTMLElement
        withdraw()
        withdraw = () => setAsking(false)
        setAsking(true)
      }}>
      {asking ? ask : children}
    </Button>
  )
}
