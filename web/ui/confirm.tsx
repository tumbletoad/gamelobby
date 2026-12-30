import type { ComponentChildren } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { Button } from './controls'
import type { IconName } from './icons'

let withdraw = () => {}

/** The first press asks, the second acts. It forgets the question after a moment, or when another one is asked. */
export function Confirm({ ask, onConfirm, children, icon, kind, label, disabled }: {
  ask: string; onConfirm: () => void; children?: ComponentChildren; icon?: IconName; kind?: 'plain' | 'quiet'; label?: string; disabled?: boolean
}) {
  const [asking, setAsking] = useState(false)
  if (asking && disabled) setAsking(false)
  useEffect(() => {
    if (!asking) return
    const timer = setTimeout(() => setAsking(false), 4000)
    return () => clearTimeout(timer)
  }, [asking])
  return (
    <Button kind={kind} icon={icon} disabled={disabled} label={asking ? undefined : label} class={asking ? 'asking' : ''}
      onClick={() => {
        if (asking) return onConfirm()
        withdraw()
        withdraw = () => setAsking(false)
        setAsking(true)
      }}>
      {asking ? ask : children}
    </Button>
  )
}
