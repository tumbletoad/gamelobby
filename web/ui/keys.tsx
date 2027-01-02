import { useLayoutEffect, useState } from 'preact/hooks'
import { acceptsKey, type Setting, type Settings } from '../../sdk/index'

const names: Record<string, string> = {
  Mouse0: 'Left mouse', Mouse1: 'Middle mouse', Mouse2: 'Right mouse', Mouse3: 'Mouse 4', Mouse4: 'Mouse 5',
  WheelUp: 'Wheel up', WheelDown: 'Wheel down', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', ArrowLeft: 'Left arrow', ArrowRight: 'Right arrow',
  ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl', AltLeft: 'Left Alt', AltRight: 'Right Alt',
  CapsLock: 'Caps Lock', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/'
}

// Codes name a position. Where the browser tells, show what this keyboard prints there.
let layout: ReadonlyMap<string, string> | undefined
const keyboard = (navigator as { keyboard?: { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> } }).keyboard
void keyboard?.getLayoutMap?.().then(map => { layout = map }).catch(() => {})

export function keyName(code: string): string {
  const printed = layout?.get(code)
  if (printed && !names[code]?.includes(' ')) return printed.toUpperCase()
  return names[code] ?? code.replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Numpad ')
}

/** One that follows takes its key from elsewhere, and looks like it. Pressing the key it has is a choice too. */
export function KeyInput({ id, value, label, hold, follows, describedBy, onChange }:
  { id: string; value: string; label: string; hold?: boolean; follows?: boolean; describedBy?: string; onChange: (code: string) => void }) {
  const [waiting, setWaiting] = useState(false)
  const [refused, setRefused] = useState('')

  useLayoutEffect(() => {
    if (!waiting) return
    const listeners = new AbortController()
    function take(event: Event, code: string) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (code !== 'Escape' && !acceptsKey(code)) return setRefused('That key is reserved')
      if (hold && code.startsWith('Wheel')) return setRefused('Choose a key or button you can hold')
      setRefused('')
      setWaiting(false)
      if (code !== 'Escape') onChange(code)
    }
    const options = { capture: true, passive: false, signal: listeners.signal }
    window.addEventListener('keydown', event => take(event, event.code), options)
    window.addEventListener('mousedown', event => { swallowClick(); take(event, `Mouse${event.button}`) }, options)
    window.addEventListener('wheel', event => {
      // A sideways scroll is no key.
      if (event.deltaY) take(event, event.deltaY < 0 ? 'WheelUp' : 'WheelDown')
      else event.preventDefault()
    }, options)
    window.addEventListener('blur', ({ target }) => {
      // A part that moves to another column loses the keyboard for a moment and has it back at once.
      if (target === window) setWaiting(false)
      else queueMicrotask(() => { if (document.activeElement !== target && !listeners.signal.aborted) setWaiting(false) })
    }, options)
    return () => listeners.abort()
  }, [waiting])

  return (
    <span class="binding">
      {refused && waiting && <small class="mistake" role="alert">{refused}</small>}
      <button id={id} type="button" class={`button key${waiting ? ' waiting' : follows ? ' follows' : ''}`} aria-describedby={describedBy}
        aria-label={`${label}: ${waiting ? 'press a key' : keyName(value)}`} onClick={() => { setRefused(''); setWaiting(true) }}>
        {waiting ? 'Press a key' : keyName(value)}
      </button>
    </span>
  )
}

/** The press that chose a mouse button still ends in a click, a menu or a history step. */
function swallowClick() {
  const press = new AbortController()
  const swallow = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation() }
  window.addEventListener('mousedown', () => press.abort(), { capture: true, once: true, signal: press.signal })
  window.addEventListener('mouseup', () => setTimeout(() => press.abort(), 50), { capture: true, once: true })
  for (const type of ['mouseup', 'click', 'auxclick', 'contextmenu']) {
    window.addEventListener(type, swallow, { capture: true, signal: press.signal })
  }
}

/** Enough to start with. A game lists its most important keys first. */
export const firstKeys = 9

/** What each key does, with the key this player has for it. */
export const Keys = ({ fields, values }: { fields: Setting[]; values: Settings }) => (
  <dl class="keys" aria-label="Controls">
    {fields.map(field => <div key={field.id}><dt>{field.label}</dt><dd><kbd>{keyName(String(values[field.id] ?? field.default))}</kbd></dd></div>)}
  </dl>
)

/** For someone about to play for the first time. */
export function KeyList({ fields, values }: { fields: Setting[]; values: Settings }) {
  const keys = fields.filter(field => field.kind === 'key')
  if (!keys.length) return null
  return (
    <>
    <Keys fields={keys.slice(0, firstKeys)} values={values} />
    {keys.length > firstKeys && <p class="note">All controls are under Preferences.</p>}
    </>
  )
}
