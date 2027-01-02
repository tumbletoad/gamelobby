import type { ComponentChildren } from 'preact'
import { useRef, useState } from 'preact/hooks'
import type { Setting, Settings, Value } from '../../sdk/index'
import { entered, type Cap, type NumberField } from '../rules'
import { fitName, namePlaces } from '../profile'
import { Icon, type IconName } from './icons'
import { keyName, KeyInput } from './keys'

type ButtonProps = {
  children?: ComponentChildren
  icon?: IconName
  kind?: 'primary' | 'plain' | 'quiet'
  label?: string
  /** More about a button than its name, on hover and for a screen reader. */
  hint?: string
  id?: string
  disabled?: boolean
  /** Keep a temporarily unavailable action in the tab order while a reply is on its way. */
  keepFocus?: boolean
  expanded?: boolean
  describedBy?: string
  class?: string
  onClick?: (event: MouseEvent) => void
}

/** Gives the keyboard to a control that changed place. With the keyboard it comes into view, and a hand on the mouse keeps the page where it is. */
export function follow(control?: HTMLElement | null) {
  control?.focus({ preventScroll: true })
  if (control?.matches(':focus-visible')) control.scrollIntoView({ block: 'nearest' })
}

/** A key held since another button had the focus is no press on this one. */
export const pressOnce = {
  onKeyDown: (event: KeyboardEvent) => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault() }
}

/** What a press removes makes room for the next one, and the second click of a double click would land on that. */
export const clickOnce = (act: () => void) => (event: MouseEvent) => { if (event.detail < 2) act() }

/** Without onClick it submits its form. `label` names a button that shows only an icon. */
export function Button({ children, icon, kind = 'plain', label, hint, id, disabled, keepFocus, expanded, describedBy, class: extra = '', onClick }: ButtonProps) {
  const pending = disabled && keepFocus && !!onClick
  return (
    <button id={id} type={onClick ? 'button' : 'submit'} class={`button ${kind} ${extra}`} disabled={disabled && !pending}
      aria-disabled={pending || undefined} aria-label={label} title={hint ?? label} aria-expanded={expanded} aria-describedby={describedBy}
      onClick={disabled ? undefined : onClick} {...pressOnce}>
      {icon && <Icon name={icon} />}{children && <span>{children}</span>}
    </button>
  )
}

/** Short facts on one line, each of them once. A narrow box breaks it between two of them. Drawings come after the words, each in a span. */
export const Facts = ({ items, children }: { items: (string | undefined)[]; children?: ComponentChildren }) =>
  <p class="facts">{[...new Set(items)].map(item => item && <span key={item}>{item}</span>)}{children}</p>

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

export function Switch({ id, checked, disabled, label, describedBy, onChange }:
  { id: string; checked: boolean; disabled?: boolean; label?: string; describedBy?: string; onChange: (on: boolean) => void }) {
  return <input id={id} type="checkbox" role="switch" class="switch" checked={checked} disabled={disabled} aria-label={label} aria-describedby={describedBy}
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
          <span data-label={option.label}>{option.label}</span>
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

/** Elsewhere says that the value comes from there, so typing the same one is a choice too. Follows shows that. Plain leaves the slider out. */
export function NumberInput({ field, value, id, label, elsewhere, follows, plain, describedBy, onChange }:
  { field: NumberField; value: number; id: string; label?: string; elsewhere?: boolean; follows?: boolean; plain?: boolean; describedBy?: string; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(value)
  /** Settle on what was typed, moved by some steps. */
  function commit(steps = 0) {
    setDraft(null)
    const next = entered(field, value, draft, steps, elsewhere)
    if (next !== undefined) onChange(next)
  }
  return (
    <span class="number">
      {!plain && <input type="range" tabIndex={-1} aria-hidden="true" min={field.min} max={field.max} step={field.step} value={shown}
        style={{ '--at': `${100 * ((Number(shown) || 0) - field.min) / (field.max - field.min || 1)}%` }}
        onInput={event => setDraft(event.currentTarget.value)} onChange={() => commit()} />}
      <input id={id} aria-label={label} type="text" inputMode="decimal" role="spinbutton" class={follows && draft === null ? 'field follows' : 'field'} autocomplete="off" aria-describedby={describedBy}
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

export function display(field: Setting, value: Value): string {
  switch (field.kind) {
    case 'toggle': return value ? 'On' : 'Off'
    case 'choice': return field.options.find(option => option.value === value)?.label ?? String(value)
    case 'key': return keyName(String(value))
    case 'number': return field.unit ? `${value}${field.unit === '°' ? '' : ' '}${field.unit}` : String(value)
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

/** Who a setting of a game is for. The same words stand in Settings, in the party and beside a round. */
export const forOthers = { title: 'What others see', note: 'Everyone you play with sees this.', icon: 'party' } as const
export const forDevice = { title: 'Just for you', note: 'Other players don’t see these settings.', icon: 'device' } as const

/** One look for every setting of every game. Without onChange it reads as plain values. */
export function Fields({ scope, title, note, icon, fields, values, cap, onChange }: {
  scope: string; title: string; note?: string; icon?: IconName; fields: Setting[]; values: Settings; cap?: Cap
  onChange?: (id: string, value: Value) => void
}) {
  if (!fields.length) return null
  const altered = fields.filter(field => values[field.id] !== field.default)
  return (
    <section class="fields" aria-label={title}>
      <header>
        {icon && <Icon name={icon} />}
        <h3>{title}</h3>
        {note && <p>{note}</p>}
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
        return (
          <div class="setting" key={field.id}>
            <div>
              {onChange ? <label for={id}>{field.label}</label> : <span>{field.label}</span>}
              {field.description && <p id={`${id}_about`}>{field.description}</p>}
              {chosen && <p id={`${id}_chosen`}>{chosen}</p>}
              {limit && <p id={`${id}_seats`}>Up to {limit.seats} {limit.seats === 1 ? 'player' : 'players'} on this map.</p>}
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
