import type { ComponentChildren, JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { ControlProfile, Game, Setting, Value } from '../../sdk/index'
import { actionsOf, addsTo, apply, baseGroups, choiceFor, clash, dpiOf, dpiRange, fullTurn, hold, isControl, kindOf, kinds, kindsIn, mousePlace, nameOf, news, ofKind, pairs, placeOf, restore, said, saidOf, sharedIn, spread, stays, valuesOf, type Choices, type Held, type Name, type Swap } from '../bindings'
import type { Profile } from '../profile'
import type { Lobby, State } from '../lobby'
import type { Place, Places } from './preferences'
import { Button, display, Fields, forDevice, NumberInput, Switch } from './controls'
import { Icon } from './icons'
import { firstKeys, KeyInput, keyName } from './keys'

type Shown = { lobby: Lobby; state: State }

const hints: Partial<Record<string, string>> = {
  sensitivity: 'The same number as in Counter-Strike.', zoomSensitivity: '1 feels like Counter-Strike.', fieldOfView: '106 equals Counter-Strike.'
}
/** What a name leaves open. GameLobby explains the shared numbers itself, the same way for every game. */
const about = (field: Setting, name: Name) => hints[sharedIn(field) ?? ''] ?? (field.description && addsTo(said(name), field.description) ? field.description : undefined)
const list = new Intl.ListFormat('en-GB')
const several = (names: string[], what = 'games') => names.length > 3 ? `${names.length} ${what}` : list.format(names)
/** Follow the lobby's queued draw before the next press can move focus elsewhere. */
const focus = (id: string, preventScroll = true) => queueMicrotask(() => document.getElementById(id)?.focus({ preventScroll }))
/** For whoever comes from elsewhere to the controls of one game. */
export const focusControls = () => focus('own-title')

/** A place for one value. One that follows shows what comes from elsewhere. What the player chose has a way back beside it, and what they
 *  chose for one game alone is marked. */
function Cell({ id, field, label, value, follows, chosen, marked, derived, undo, back, plain, about, onChange }: {
  id: string; field: Setting; label: string; value: Value; follows?: boolean; chosen: boolean; marked?: boolean; derived?: boolean; undo: string; /** What comes back. */ back: string; plain?: boolean; about?: string; onChange: (value: Value | null) => void
}) {
  const shared = { id, label: follows ? `${label}, as in the first column` : label, follows, describedBy: about }
  return (
    <span class={chosen && marked ? 'cell own' : 'cell'}>
      {field.kind === 'key' ? <KeyInput {...shared} value={String(value)} hold={field.hold} onChange={onChange} />
        : field.kind === 'number' ? <NumberInput {...shared} elsewhere={!chosen || derived} field={field} value={Number(value)} plain={plain} onChange={onChange} />
        // A switch has no third position for a value that comes from elsewhere.
        : plain ? <select id={id} class={follows ? 'field follows' : 'field'} aria-label={shared.label} aria-describedby={about} value={follows ? '' : String(value)}
            onChange={event => onChange(event.currentTarget.value === 'true')}>
            {/* The list offers only real choices, so also the value it has now. */}
            {follows && <option value="" hidden>{display(field, value)}</option>}<option value="true">On</option><option value="false">Off</option>
          </select>
        : <Switch id={id} label={label} checked={value === true} describedBy={about} onChange={onChange} />}
      {chosen ? <button type="button" class="undo" aria-label={undo} title={back} onClick={() => { onChange(null); focus(id) }}><Icon name="undo" /></button> : <i />}
    </span>
  )
}

/** Two actions on one key, on a line of its own. The words on the button say for which games it changes something. */
interface Trouble { text: string; label?: string; act?: () => void; more?: Trouble }
/** An action or number, the words about it and a cell for each column. */
function Row({ id, name, notes = [], troubles = [], children }: {
  id: string; name: Name; notes?: (string | false | undefined)[]; troubles?: Trouble[]; children: ComponentChildren
}) {
  const told = notes.filter(Boolean)
  return (
    <div class="bind">
      <div id={`${id}_about`}>
        <span>{name.name}{name.also && <> <span class="also">({name.also})</span></>}</span>
        {told.length > 0 && <p>{told.map(note => <span key={note}>{note} </span>)}</p>}
        {troubles.map(({ more, ...one }) => <p key={one.text + one.label} class="mistake">{[one, ...more ? [more] : []].map(({ text, label, act }) => (
          <span key={text}>{text} {act && <button type="button" class="reset" onClick={act}>{label}</button>} </span>))}</p>)}
      </div>
      {children}
    </div>
  )
}

/** One press for every swap that gives the same key. It leaves the page with its button, so the keyboard goes to the row. */
const give = (lobby: Lobby, row: string, swaps: Swap[], to = swaps[0] && said(swaps[0].name)): Partial<Trouble> => swaps[0] ? {
  label: `Give ${keyName(swaps[0].key)} to ${to}`, act() { for (const { place, id, key } of swaps) lobby.setLocal(place, { [id]: key }); focus(row) }
} : {}

const turn = (field: Setting, value: Value, dpi?: number) => !!dpi && sharedIn(field) === 'sensitivity' && `A full turn takes ${fullTurn(Number(value), dpi).toFixed(1)} cm.`
/** The browser tells only once this game has asked for the mouse. */
const acceleration = (field: Setting, raw?: boolean) => raw !== undefined && sharedIn(field) === 'sensitivity' && (raw ? 'Mouse acceleration is off in the game.' : 'This browser did not let the game turn off mouse acceleration.')

const refusal = (game: string, field: Setting, wish: Value, { field: own, value }: Held) => `${game} cannot use ${display(field, wish)} and uses ${display(own, value)}.`
/** The same for a key from before the game wanted one to hold. */
const outdated = (game: Game, one: Held) => one.refused && refusal(game.name, one.field, one.refused, one)
const undoBase = (label: string, kind: ControlProfile) => ({ undo: `Undo ${label} in ${kinds[kind].every.toLowerCase()}`, back: 'Back to the default of each game' })

function Dpi({ lobby, state }: Shown) {
  const dpi = dpiOf(state.profile)
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <Row id="mouse-dpi" name={{ name: 'Mouse DPI' }} notes={['Optional. Shows how far your mouse moves for a full turn.']}>
      <span class="cell">
        <input id="mouse-dpi" class="field" inputMode="numeric" autocomplete="off" aria-label="Mouse DPI" aria-describedby="mouse-dpi_about" placeholder="800" value={draft ?? dpi ?? ''}
          onInput={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => event.key === 'Enter' && event.currentTarget.blur()}
          onBlur={event => {
            const typed = event.currentTarget.value.trim(), next = Math.round(Number(typed))
            setDraft(null)
            if ((!typed || next >= dpiRange.min && next <= dpiRange.max) && next !== (dpi ?? 0)) lobby.setLocal(mousePlace, { dpi: next || null })
          }} /><i />
      </span>
    </Row>
  )
}

/** The sections of a table in two halves of about the same length, each below the same titles. */
function halves(sections: { rows: number; view: JSX.Element }[], titles?: JSX.Element) {
  const all = sections.reduce((sum, { rows }) => sum + rows + 1, 0)
  let above = 0
  const first = sections.filter(({ rows }, index) => {
    const starts = above
    above += rows + 1
    return !index || (starts + above) / 2 < all / 2
  })
  return [first, sections.slice(first.length)].map((half, index) => half.length > 0 && <div key={index} class="half">{titles}{half.map(({ view }) => view)}</div>)
}

/** What every game of a kind gets, unless a game differs. */
function KindView({ lobby, state, kind }: Shown & { kind: ControlProfile }) {
  const { catalog: { games }, profile, before } = state
  const { name } = kinds[kind], every = kinds[kind].every.toLowerCase(), place = placeOf(kind), groups = baseGroups(games, kind), all = groups.flatMap(({ fields }) => fields)
  const names = ofKind(games, kind).map(game => game.name)
  /** The action and its games, because one press here can change all of them. It is for the kind, or for each of these games alone. */
  function receiver(swaps: Swap[]) {
    if (!swaps[0]) return
    const { place: to, id } = swaps[0]
    return to === place ? `${all.find(field => field.id === id)!.label} in ${every}` : `${saidOf(swaps.map(({ name }) => name))} in ${several(swaps.map(({ place }) => games.find(({ id }) => id === place)!.name))}`
  }
  const chosen = all.filter(field => choiceFor(profile, kind, field.id) !== undefined)
  return (
    <section class="bindings" aria-label={name}>
      <h2 id="every-title" class="heading" tabIndex={-1}>{name}</h2>
      <div class="intro">
        <p>For {names.length > 3 ? `all ${names.length} games` : list.format(names)}. A game can differ.</p>
        {chosen.length > 0 && <Button onClick={() => { lobby.setLocal(place, Object.fromEntries(all.map(({ id }) => [id, null]))); focus('every-title') }}>Restore defaults</Button>}
      </div>
      <div class="table">
        {halves(groups.map(({ group, fields }) => ({ rows: fields.length, view: (
          <section key={group} aria-label={group}>
            <h3>{group}</h3>
            {fields.map(field => {
              const id = `every-${field.id}`, choice = choiceFor(profile, kind, field.id), value = choice ?? field.default
              const { differ: found, clashes } = news(games, kind, field.id, value, profile, before)
              // With a choice for the kind, a game that differs without one of its own could not take it.
              const refused = choice === undefined ? [] : found.filter(({ held }) => !held.own), differ = found.filter(one => !refused.includes(one))
              const others = differ.slice(0, 2).map(({ game, held }) => `${display(held.field, held.value)} in ${game}`)
              if (differ.length > 2) others.push(`different in ${differ.length - 2} more`)
              return (
                <Row key={field.id} id={id} name={{ name: field.label }}
                  notes={[hints[field.id], turn(field, value, dpiOf(profile)), ...refused.map(({ game, held }) => refusal(game, field, value, held)), others.length > 0 && `${list.format(others)}.`]}
                  troubles={clashes.map(({ games, label, swaps }) => ({ text: `Same key as ${label} in ${list.format(games)}.`, ...give(lobby, id, swaps, receiver(swaps)) }))}>
                  <Cell id={id} field={field} label={`${field.label} in ${every}`} value={value} chosen={choice !== undefined} about={`${id}_about`}
                    {...undoBase(field.label, kind)} onChange={next => lobby.setLocal(place, { [field.id]: next })} />
                </Row>
              )
            })}
            {fields.some(({ id }) => id === 'sensitivity') && <Dpi lobby={lobby} state={state} />}
          </section>
        ) })))}
      </div>
    </section>
  )
}

/** Two ways back: to the base, which is what the kind gives, or to what the game itself brings. Without choices for the kind that is the same.
 *  An action that only this game has follows nothing. A button that leaves hands the keyboard to the title. */
function Resets({ lobby, profile, game, held, title }: { lobby: Lobby; profile: Profile; game: Game; held: Held[]; title: string }) {
  const kind = kindOf(game), shared = held.filter(({ field }) => sharedIn(field)), differs = ({ value, follows, own }: Held) => own || value !== follows
  function set(choices: Choices) {
    lobby.setLocal(game.id, choices)
    focus(title)
  }
  return (
    <div class="resets">
      {kind && held.some(({ based }) => based) && shared.some(differs) && <Button onClick={() => set(Object.fromEntries(shared.map(({ field }) => [field.id, null])))} hint={`${kinds[kind].every} decides again for ${game.name}`}>Use base</Button>}
      {held.some(({ field, value, follows, own }) => value !== field.default || own && follows === value) && <Button hint={`Everything as ${game.name} itself brings it`} onClick={() => set(restore(game, profile))}>Restore game defaults</Button>}
    </div>
  )
}

/** Someone who set up one game first wants the same in the others. They read what that does to the others before they press. */
function Spread({ lobby, state: { profile, catalog: { games } }, game }: Shown & { game: Game }) {
  const kind = kindOf(game), edits = spread(profile, games, game)
  if (!kind || !Object.keys(edits).length) return null
  const next = apply(profile, edits), every = kinds[kind].every.toLowerCase()
  const others = ofKind(games, kind).filter(other => other !== game).map(other => ({ name: other.name, now: hold(other, profile), then: hold(other, next) }))
  const moved = others.filter(({ now, then }) => JSON.stringify(valuesOf(now)) !== JSON.stringify(valuesOf(then))).map(({ name }) => name)
  const left = stays(profile, games, game).map(({ one: { field, value }, games }) => `${said(nameOf(game, field))} stays in ${game.name} only. ${games.length ? `${list.format(games)} cannot use ${display(field, value)}. ` : ''}`).join('')
  const crowded = others.filter(({ now, then }) => pairs(then).some(pair => !pairs(now).includes(pair))).map(({ name }) => name)
  return (
    <div class="spread">
      <Button describedBy="spread-about" onClick={() => { lobby.edit(edits); focus('own-title') }}>Use these for {every}</Button>
      <p id="spread-about">{moved.length ? `This also changes ${several(moved, 'other games')}. What a game has of its own stays.${crowded.length ? ` Two actions then share a key in ${list.format(crowded)}.` : ''}` : `${game.name} keeps what it has, and later games start with it.`} {left}</p>
    </div>
  )
}

/** What one game can solve, and for itself alone. */
function troublesOf(lobby: Lobby, state: State, game: Game, held: Held[], one: Held, row: string): Trouble[] {
  const { others, swap } = clash(game, held, one, state.before[game.id])
  return others.length ? [{ text: `Same key as ${list.format(others.map(({ field }) => said(nameOf(game, field))))}.`, ...give(lobby, row, swap ? [swap] : []) }] : []
}

/** The cell for the game itself. Beside the base it tells whether it is the same. */
function OwnCell({ lobby, game, one, id, same, two }: { lobby: Lobby; game: Game; one: Held; id: string; same?: boolean; two?: boolean }) {
  const { field, value, follows, own, derived, refused } = one, name = said(nameOf(game, field))
  return <Cell id={id} field={field} label={two ? `${name} in ${game.name}` : name} value={value} follows={same} chosen={own || !!refused} marked derived={derived} plain={two} about={`${id}_about`}
    undo={`Undo ${name} in ${game.name}`} back={`Back to ${display(field, follows)}`} onChange={next => lobby.setLocal(game.id, { [field.id]: next })} />
}

/** One game beside its kind, in one table. */
function GameView({ lobby, state, game }: Shown & { game: Game }) {
  const { profile, catalog: { games } } = state
  const kind = kindOf(game), held = hold(game, profile).filter(({ field }) => isControl(field))
  const groups = kind ? baseGroups(games, kind).map(({ group, fields }) => ({ group, rows: fields.flatMap(field => {
    const one = held.find(one => sharedIn(one.field) === field.id)
    return one ? [{ field, one }] : []
  }) })).filter(({ rows }) => rows.length) : []
  const alone = kind ? held.filter(({ field }) => !sharedIn(field)) : held
  const dpi = dpiOf(profile), rest = kind ? ofKind(games, kind).filter(other => other !== game) : []
  /** The first column counts for the other games too. What goes wrong there is solved on the page of the kind. The same clash as in this game
   *  is no second one, so it joins that line. */
  function troubles(field: Setting, one: Held, base: Value, id: string): Trouble[] {
    const own = troublesOf(lobby, state, game, held, one, id), met = own[0] && actionsOf(clash(game, held, one).others)
    const beyond = news(rest, kind!, field.id, base, profile).clashes.map(({ actions, label, games }) => ({ same: actions === met, games, label }))
    const see = (text: string): Trouble => ({ text, label: `See ${kinds[kind!].name}`, act() { lobby.turnTo('controls', placeOf(kind!)); focus(`every-${field.id}`, false) } })
    const also = beyond.flatMap(({ same, games }) => same ? games : [])
    return [...own.map(one => also.length ? { ...one, more: see(`Also in ${list.format(also)}.`) } : one),
      ...beyond.filter(({ same }) => !same).map(({ label, games }) => see(`Same key as ${label} in ${list.format(games)}.`))]
  }
  const sections = [...groups.map(({ group, rows }) => ({ rows: rows.length, view: (
      <section key={group} aria-label={group}>
        <h3>{group}</h3>
        {rows.map(({ field, one }) => {
          const id = `own-${one.field.id}`, choice = choiceFor(profile, kind!, field.id), base = choice ?? field.default
          const differs = one.value !== base, name = nameOf(game, one.field)
          return (
            <Row key={field.id} id={id} name={name} troubles={troubles(field, one, base, id)}
              notes={[about(one.field, name), turn(field, one.value, dpi), acceleration(field, state.raw[game.id]), outdated(game, one) ||
                differs && !one.own && (choice !== undefined ? refusal(game.name, field, base, one) : one.value !== one.field.default ? `${game.name} keeps ${display(one.field, one.value)} from before.` : `${game.name} starts with ${display(one.field, one.value)}.`)]}>
              <Cell id={`every-${field.id}`} field={field} label={`${said(name)} in ${kinds[kind!].every.toLowerCase()}`} value={base} chosen={choice !== undefined} plain about={`${id}_about`}
                {...undoBase(said(name), kind!)} onChange={next => lobby.setLocal(placeOf(kind!), { [field.id]: next })} />
              <OwnCell lobby={lobby} game={game} one={one} id={id} same={!differs && !one.own && !one.refused} two />
            </Row>
          )
        })}
        {rows.some(({ field }) => field.id === 'sensitivity') && <Dpi lobby={lobby} state={state} />}
      </section>
    ) })), ...alone.length > 0 ? [{ rows: alone.length, view: (
      <section key="alone" aria-label={kind ? `Only in ${game.name}` : 'Controls'}>
        <h3>{kind ? `Only in ${game.name}` : 'Controls'}</h3>
        {alone.map(one => {
          const id = `own-${one.field.id}`, name = nameOf(game, one.field)
          return (
            <Row key={id} id={id} name={name} notes={[about(one.field, name), outdated(game, one)]} troubles={troublesOf(lobby, state, game, held, one, id)}>
              {/* Every shooter has no such action, so its column has nothing here. */}
              {kind && <span />}
              <OwnCell lobby={lobby} game={game} one={one} id={id} />
            </Row>
          )
        })}
      </section>
    ) }] : []]
  const titles = kind && <div class="bind titles" aria-hidden="true"><span>Action</span><b><span class="long">{kinds[kind].every}</span><span class="short">Base</span></b><b><span class="long">Only </span>{game.name}</b></div>
  return (
    <section class={kind ? 'bindings two' : 'bindings'} aria-label={game.name}>
      <h2 id="own-title" class="heading" tabIndex={-1}>{game.name}</h2>
      <div class="intro">
        {rest.length > 0 && <p>The first column also changes {several(rest.map(({ name }) => name), 'other games')}.</p>}
        <Resets lobby={lobby} profile={profile} game={game} held={held} title="own-title" />
        <Spread lobby={lobby} state={state} game={game} />
      </div>
      <div class="table">{halves(sections, titles)}</div>
    </section>
  )
}

/** The kinds in this library, then its games. */
export function controlPlaces({ catalog: { games }, profile }: State): Places {
  const own = (game: Game) => hold(game, profile).filter(({ field, own }) => own && isControl(field)).length
  return { label: 'Controls for', groups: [
    { title: 'For every', places: kindsIn(games).map((kind): Place => ({ id: placeOf(kind), name: kinds[kind].name })) },
    { title: 'For one game', places: games.filter(game => game.localSettings.some(isControl)).map(game => ({ id: game.id, name: game.name, own: own(game) })) }
  ] }
}

export function ControlSettings({ lobby, state, place }: Shown & { place: string }) {
  const { games } = state.catalog, game = games.find(({ id }) => id === place)
  return game ? <GameView lobby={lobby} state={state} game={game} /> : <KindView lobby={lobby} state={state} kind={kindsIn(games).find(kind => placeOf(kind) === place)!} />
}

/** Everything one game keeps on this device, for the party and beside a round. It opens with what differs, the mouse and the
 *  keys the game lists first. A row that had a reason to show stays, so the keyboard keeps its place when the reason is gone. */
export function GameControls({ lobby, state, game, scope }: Shown & { game: Game; scope: string }) {
  const held = hold(game, state.profile), controls = held.filter(({ field }) => isControl(field))
  const keys = controls.filter(({ field }) => field.kind === 'key'), ordered = [...controls.filter(({ field }) => field.kind !== 'key'), ...keys]
  const [all, setAll] = useState(false)
  const [first] = useState(() => new Set<string>())
  const rows = ordered.map(one => ({ one, troubles: troublesOf(lobby, state, game, controls, one, `${scope}-${one.field.id}`) }))
  for (const { one, troubles } of rows) if (one.own || one.based || one.refused || one.field.kind !== 'key' || keys.indexOf(one) < firstKeys || troubles.length) first.add(one.field.id)
  const shown = rows.filter(({ one }) => all || first.has(one.field.id))
  return (
    <>
      {rows.length > 0 && (
        <section class="bindings compact" aria-label="Controls">
          <header><h3 id={`${scope}-title`} tabIndex={-1}>Controls</h3><Resets lobby={lobby} profile={state.profile} game={game} held={controls} title={`${scope}-title`} /></header>
          {shown.map(({ one, troubles }) => {
            const id = `${scope}-${one.field.id}`, name = nameOf(game, one.field)
            return (
              <Row key={id} id={id} name={name} troubles={troubles}
                notes={[about(one.field, name), turn(one.field, one.value, dpiOf(state.profile)), acceleration(one.field, state.raw[game.id]), outdated(game, one)]}>
                <OwnCell lobby={lobby} game={game} one={one} id={id} />
              </Row>
            )
          })}
          {first.size < rows.length && <Button class="all" expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${rows.length} controls`}</Button>}
        </section>
      )}
      <Fields scope={scope} {...forDevice} fields={game.localSettings.filter(field => !isControl(field))} values={lobby.localSettings(game.id)}
        onChange={(id, value) => lobby.setLocal(game.id, { [id]: value })} />
    </>
  )
}
