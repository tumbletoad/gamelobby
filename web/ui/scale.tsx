import { useLayoutEffect, useReducer, useRef } from 'preact/hooks'
import { scales } from '../../shared/scale'
import type { Lobby } from '../lobby'
import { scaleIn, watchScreen } from '../scale'
import { Button } from './controls'

/** Makes the whole interface smaller or larger on this device. What it shows is always what the player sees. */
export function InterfaceSize({ lobby, chosen }: { lobby: Lobby; chosen?: number }) {
  const [, look] = useReducer((n: number) => n + 1, 0), row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => watchScreen(window, () => look(0)), [])
  const { wanted, shown } = scaleIn(window, chosen), automatic = scaleIn(window, undefined).shown
  // At the end of the range a button switches off. The keyboard goes on at the other one.
  useLayoutEffect(() => {
    if (document.activeElement?.matches(':disabled') && row.current!.contains(document.activeElement)) row.current!.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
  })
  // The words about the room in this window come and go, which moves the buttons below them.
  useLayoutEffect(() => {
    const at = document.activeElement
    if (row.current!.contains(at)) at!.scrollIntoView({ block: 'nearest' })
  }, [chosen])
  const step = (by: number) => lobby.remember({ scale: shown + by * scales.step })
  return (
    <div class="setting" ref={row} role="group" aria-labelledby="scale-name">
      <div>
        <span id="scale-name">Interface size</span>
        {wanted > shown && <p>This window has room for {shown}%. A larger one gets {wanted}%.</p>}
      </div>
      <div class="sizing">
        <Button icon="minus" label="Smaller" disabled={shown <= scales.least} onClick={() => step(-1)} />
        <output aria-label="Size">{shown}%</output>
        <Button icon="plus" label="Larger" disabled={wanted > shown || shown >= scales.most} onClick={() => step(1)} />
        <button type="button" class="button" aria-pressed={chosen === undefined} onClick={() => lobby.remember({ scale: undefined })}>Automatic ({automatic}%)</button>
      </div>
    </div>
  )
}
