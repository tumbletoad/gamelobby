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
    // The shorter label moves its neighbours, and the button itself changes what it does. So a press that has begun
    // reaches its button first, however long it is held. A touch clicks a moment after its release.
    let pressed: 'here' | 'elsewhere' | '' = '', late = false
    let settling: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => { late = true; if (!pressed) forget() }, 4000)
    const settle = () => {
      clearTimeout(settling)
      if (late || pressed === 'elsewhere') forget()
      pressed = ''
    }
    const press = ({ target }: Event) => {
      settle()
      pressed = button.current?.contains(target as Node) ? 'here' : 'elsewhere'
    }
    const release = () => { clearTimeout(settling); settling = setTimeout(settle, 100) }
    // Safari gives a clicked button no focus, or gives it to a panel around it. So listen everywhere.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      forget()
    }
    const moved = ({ target }: FocusEvent) => { if (!pressed && !(target as Node).contains(button.current)) forget() }
    const listeners = new AbortController(), { signal } = listeners
    window.addEventListener('keydown', escape, { capture: true, signal })
    window.addEventListener('focusin', moved, { signal })
    window.addEventListener('pointerdown', press, { capture: true, signal })
    window.addEventListener('pointerup', release, { capture: true, signal })
    window.addEventListener('pointercancel', release, { capture: true, signal })
    // Space clicks when it is let go.
    window.addEventListener('keydown', event => { if (event.key === ' ' && !event.repeat) press(event) }, { capture: true, signal })
    window.addEventListener('keyup', event => { if (event.key === ' ') release() }, { capture: true, signal })
    window.addEventListener('blur', forget, { signal })
    return () => { clearTimeout(timer); clearTimeout(settling); listeners.abort() }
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
