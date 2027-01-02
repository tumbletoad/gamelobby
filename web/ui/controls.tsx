import type { ComponentChildren } from 'preact'
import { useRef, useState } from 'preact/hooks'
import { accepts, type Setting, type Settings, type Value } from '../../sdk/index'
import { snap, type Cap, type NumberField } from '../rules'
import { fitName, namePlaces } from '../profile'
import { Icon, type IconName } from './icons'
import { keyName, KeyInput, sharedWith } from './keys'

type ButtonProps = {
  children?: ComponentChildren
  icon?: IconName
  kind?: 'primary' | 'plain' | 'quiet'
  label?: string
  /** More about a button than its name, on hover and for a screen reader. */
  hint?: string
  id?: string
  disabled?: boolean
  expanded?: boolean
  describedBy?: string
  class?: string
  onClick?: (event: MouseEvent) => void
}

/** Without onClick it submits its form. `label` names a button that shows only an icon. */
export function Button({ children, icon, kind = 'plain', label, hint, id, disabled, expanded, describedBy, class: extra = '', onClick }: ButtonProps) {
  return (
    <button id={id} type={onClick ? 'button' : 'submit'} class={`button ${kind} ${extra}`} disabled={disabled}
      aria-label={label} title={hint ?? label} aria-expanded={expanded} aria-describedby={describedBy} onClick={onClick}
      // A key held since another button had the focus is no press on this one.
      onKeyDown={event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault() }}>
      {icon && <Icon name={icon} />}{children && <span>{children}</span>}
    </button>
  )
}

/** Short facts on one line, each of them once. A narrow box breaks it between two of them. */
export const Facts = ({ items }: { items: (string | undefined)[] }) =>
  <p class="facts">{[...new Set(items)].map(item => item && <span key={item}>{item}</span>)}</p>

export function Notice({ text, mistake = true, children, onClose }: { text: string; mistake?: boolean; children?: ComponentChildren; onClose?: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const before = useRef<HTMLElement | null>(null)
  // The button leaves with the notice. Go back to where the player came from, or to the start of the panel.
  function close() {
    before.current?.focus()
    if (!before.current || box.current?.contains(document.activeElement)) {
      (box.current?.closest<HTMLElement>('.sheet') ?? document.querySelector('h1'))?.focus({ preventScroll: true })
    }
    onClose!()
  }
  return (
    <div ref={box} class={mistake ? 'notice wrong' : 'notice'} role={mistake ? 'alert' : 'status'}
      onFocusIn={event => { if (event.relatedTarget instanceof HTMLElement) before.current = event.relatedTarget }}>
      <Icon name={mistake ? 'warning' : 'info'} /><p>{text}</p>
      {children}
      {onClose && <Button kind="quiet" icon="close" label="Dismiss" onClick={close} />}
    </div>
  )
}

export function Switch({ id, checked, describedBy, onChange }:
  { id: string; checked: boolean; describedBy?: string; onChange: (on: boolean) => void }) {
  return <input id={id} type="checkbox" role="switch" class="switch" checked={checked} aria-describedby={describedBy}
    onChange={event => onChange(event.currentTarget.checked)} />
}

/** A field that takes what a name has room for. It counts whole characters, which maxlength does not.
 *  While an input method composes, the text is not a name yet, and a change to it would end that. */
export function nameField(changed: (name: string) => void) {
  function settle({ currentTarget: field }: { currentTarget: HTMLInputElement }) {
    const [before, after] = fitName(field.value, field.selectionEnd ?? undefined)
    if (before + after !== field.value) {
      field.value = before + after
      field.setSelectionRange(before.length, before.length)
    }
    changed(field.value)
  }
  return {
    class: 'field', maxLength: namePlaces, autocomplete: 'nickname', spellcheck: false, onCompositionEnd: settle,
    onInput: (event: { currentTarget: HTMLInputElement; isComposing: boolean }) => { if (!event.isComposing) settle(event) }
  } as const
}

export function Segments<T extends string>({ name, legend, value, options, onChange }:
  { name: string; legend: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <div class="segments" role="radiogroup" aria-label={legend}>
      {options.map(option => (
        <label key={option.value}>
          <input type="radio" name={name} value={option.value} checked={option.value === value}
            onChange={() => onChange(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  )
}

/** A field that selects all it holds once it has the keyboard. Safari then takes that selection for its own and does not scroll to the field, so Tab does here. */
export const selects = {
  onFocus: (event: { currentTarget: HTMLInputElement }) => event.currentTarget.select(),
  onKeyUp: (event: { key: string; currentTarget: HTMLInputElement }) => {
    if (event.key === 'Tab') event.currentTarget.scrollIntoView({ block: 'nearest' })
  }
}

function NumberInput({ field, value, id, describedBy, onChange }:
  { field: NumberField; value: number; id: string; describedBy?: string; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(value)
  /** Settle on what was typed, moved by some steps. */
  function commit(steps = 0) {
    setDraft(null)
    const typed = shown.trim() ? Number(shown.replace(',', '.')) : NaN
    const wanted = Number.isFinite(typed) ? typed : value
    const next = !steps && accepts(field, wanted) ? wanted : snap(field, wanted + steps * field.step)
    if (next !== undefined && next !== value) onChange(next)
  }
  return (
    <span class="number">
      <input type="range" tabIndex={-1} aria-hidden="true" min={field.min} max={field.max} step={field.step} value={shown}
        onInput={event => setDraft(event.currentTarget.value)} onChange={() => commit()} />
      <input id={id} type="text" inputMode="decimal" role="spinbutton" class="field" autocomplete="off" aria-describedby={describedBy}
        aria-valuemin={field.min} aria-valuemax={field.max} aria-valuenow={value} value={shown}
        onInput={event => setDraft(event.currentTarget.value)} onBlur={() => commit()}
        {...selects}
        onKeyDown={event => {
          const direction = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0
          if (event.key === 'Enter') commit()
          else if (event.key === 'Escape' && draft !== null) {
            event.stopPropagation()
            setDraft(null)
          } else if (direction) {
            event.preventDefault()
            commit(direction)
          }
        }} />
      <span class="unit">{field.unit}</span>
    </span>
  )
}

function display(field: Setting, value: Value): string {
  switch (field.kind) {
    case 'toggle': return value ? 'On' : 'Off'
    case 'choice': return field.options.find(option => option.value === value)?.label ?? String(value)
    case 'key': return keyName(String(value))
    case 'number': return field.unit ? `${value} ${field.unit}` : String(value)
  }
}

function Control({ field, value, id, describedBy, onChange }:
  { field: Setting; value: Value; id: string; describedBy?: string; onChange: (value: Value) => void }) {
  switch (field.kind) {
    case 'toggle': return <Switch id={id} checked={value === true} describedBy={describedBy} onChange={onChange} />
    case 'number': return <NumberInput field={field} value={Number(value)} id={id} describedBy={describedBy} onChange={onChange} />
    case 'key': return <KeyInput id={id} value={String(value)} label={field.label} hold={field.hold} describedBy={describedBy} onChange={onChange} />
    case 'choice': return (
      <select id={id} class="field" value={String(value)} aria-describedby={describedBy}
        onChange={event => onChange(event.currentTarget.value)}>
        {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    )
  }
}

/** One look for every setting of every game. Without onChange it reads as plain values. */
export function Fields({ scope, title, fields, values, cap, onChange }: {
  scope: string; title: string; fields: Setting[]; values: Settings; cap?: Cap
  onChange?: (id: string, value: Value) => void
}) {
  if (!fields.length) return null
  const altered = fields.filter(field => values[field.id] !== field.default)
  return (
    <section class="fields" aria-label={title}>
      <header>
        <h3>{title}</h3>
        {onChange && altered.length > 0 && (
          <button type="button" class="reset" onClick={() => altered.forEach(field => onChange(field.id, field.default))}>
            Restore defaults
          </button>
        )}
      </header>
      {fields.map(declared => {
        const id = `${scope}-${declared.id}`
        const limit = cap?.field.id === declared.id ? cap : undefined
        const field = limit?.field ?? declared
        const held = values[field.id] ?? field.default
        const chosen = field.kind === 'choice' ? field.options.find(option => option.value === held)?.description : undefined
        const about = [field.description && `${id}_about`, chosen && `${id}_chosen`, limit && `${id}_seats`].filter(Boolean).join(' ') || undefined
        // The room keeps a higher number for a larger map. Only a change by the host replaces it.
        const value = limit ? Math.min(Number(held), limit.field.max) : held
        const clash = field.kind === 'key' ? sharedWith(fields, values, field) : []
        return (
          <div class="setting" key={field.id}>
            <div>
              {onChange ? <label for={id}>{field.label}</label> : <span>{field.label}</span>}
              {field.description && <p id={`${id}_about`}>{field.description}</p>}
              {chosen && <p id={`${id}_chosen`}>{chosen}</p>}
              {limit && <p id={`${id}_seats`}>Up to {limit.seats} {limit.seats === 1 ? 'player' : 'players'} on this map.</p>}
              {clash.length > 0 && <p class="mistake">Same key as {clash.join(' and ')}</p>}
            </div>
            {onChange
              ? <Control field={field} value={value} id={id} describedBy={about} onChange={next => onChange(field.id, next)} />
              : <span class="value">{display(field, value)}</span>}
          </div>
        )
      })}
    </section>
  )
}

/** What a game keeps on this device: how it feels, then its keys. `raw` says whether the browser left out the system's
 *  mouse acceleration when the game last asked. */
export function DeviceFields({ scope, title, fields, values, raw, onChange }: {
  scope: string; title: string; fields: Setting[]; values: Settings; raw?: boolean; onChange: (id: string, value: Value) => void
}) {
  const keys = fields.filter(field => field.kind === 'key')
  const mouse = raw ? 'Mouse acceleration is off in the game.' : 'This browser did not let the game turn off mouse acceleration.'
  const feel = fields.filter(field => field.kind !== 'key').map(field => raw === undefined || field.kind !== 'number' || field.shared !== 'sensitivity'
    ? field : { ...field, description: [field.description, mouse].filter(Boolean).join(' ') })
  return (
    <>
      <Fields scope={scope} title={title} fields={feel} values={values} onChange={onChange} />
      <Fields scope={scope} title="Controls" fields={keys} values={values} onChange={onChange} />
    </>
  )
}
