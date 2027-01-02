import type { ComponentChildren, RefObject } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog } from '../../sdk/index'
import { keyOf, least as sizes, shares, usualShare, type Place, type Room, type Tab } from '../documents'
import type { Lobby, State } from '../lobby'
import { findGame } from '../rules'
import { remOf, roomIn, watchScreen } from '../scale'
import { Button, Notice } from './controls'
import { GameDetail } from './detail'
import { GuidePage, OwnWindow } from './guide'
import { Icon, type IconName } from './icons'
import { PlaceButtons } from './placement'
import { enter, forget, useReading } from './reading'
import { News, pages } from './shell'

/** The size of the window in rem, and again after every change of it or of the scale. Comes after what sets the scale. */
export function useRoom(scale: number | undefined): Room {
  const [room, setRoom] = useState<Room>({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const look = () => setRoom(last => {
      const next = roomIn(document)
      return next.width === last.width && next.height === last.height ? last : next
    })
    look()
    return watchScreen(window, look)
  }, [scale])
  return room
}

const titleOf = (catalog: Catalog, { kind, id }: Tab) => `${findGame(catalog, id)?.name ?? 'Game'}${kind === 'guide' ? ' guide' : ''}`
const iconOf = ({ kind }: Tab): IconName => kind === 'guide' ? 'book' : 'games'

/** What had the keyboard before the player opened this, and which of their requests it answers already. */
export interface Turn { opener: Element | null; asked: number }

/** What the player has open, in one row of tabs. Its place is only a matter of styles, so the same page moves from one to the next and keeps all it has. */
export function Documents({ lobby, state, shown, at, room, turn }: {
  lobby: Lobby; state: State; shown: Tab; at: Place | 'whole'; room: Room
  turn: RefObject<Turn>
}) {
  const { catalog, documents: { tabs, asked }, profile, problem } = state
  const root = useRef<HTMLElement>(null), frame = useRef<HTMLDivElement>(null), pane = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const key = keyOf(shown), reading = `${key}/${shown.opened}`, title = titleOf(catalog, shown), covers = at !== 'side'
  const { share } = shares(room, profile.documents?.share)

  // The page beside it makes room. It goes before anything asks for the keyboard.
  useLayoutEffect(() => {
    const app = document.getElementById('app')!
    app.dataset.documents = at
    return () => { delete app.dataset.documents; app.style.removeProperty('--beside') }
  }, [at])
  useLayoutEffect(() => { if (!covers) widen(room, share) }, [covers, room, share])
  useLayoutEffect(() => {
    const look = () => setNarrow(frame.current!.getBoundingClientRect().width < 32 * remOf(document))
    look()
    const watch = new ResizeObserver(look)
    watch.observe(frame.current!)
    return () => watch.disconnect()
  }, [room])
  useLayoutEffect(() => forget(tabs.map(tab => `${keyOf(tab)}/${tab.opened}`)), [tabs])

  // What the player opens gets the keyboard, and gives it back later.
  useLayoutEffect(() => {
    const last = turn.current!, from = document.activeElement
    // The party can also open one, and then whoever is busy elsewhere goes on there.
    if (last.asked === asked) return
    last.asked = asked
    if (from && from !== document.body && !root.current!.contains(from)) last.opener = from
    enter(pane.current!, reading)
  }, [asked])
  // A press can take its own button away, and what lies behind it is out of reach.
  const had = !!root.current?.contains(document.activeElement)
  useLayoutEffect(() => {
    const now = document.activeElement, away = !now || now === document.body
    if (!away && root.current!.contains(now) ? !now.matches(':disabled') : !had && (!covers || !away && (at === 'page' && !now.closest('.content') || now.closest('dialog')))) return
    enter(pane.current!, reading)
  })

  // The press began beside it too, so letting go of a selection there closes nothing.
  const began = useRef(false)
  const role = at === 'side' ? 'complementary' : at === 'page' ? 'main' : 'dialog'
  const name = pages.find(({ page }) => page === state.page)!
  return (
    <section ref={root} class="documents" data-at={at} role={role} aria-modal={role === 'dialog' || undefined} aria-label={title}
      onPointerDown={event => { began.current = event.target === root.current }}
      onClick={event => { if (at === 'window' && began.current && event.target === root.current && !document.activeElement?.matches('input, textarea')) lobby.hideDocuments() }}
      onKeyDown={event => { if (event.key === 'Escape' && !(event.target as Element).closest('dialog')) lobby.hideDocuments() }}>
      {at === 'side' && <Splitter lobby={lobby} room={room} share={share} />}
      <div ref={frame} class="frame" id="documents" tabIndex={-1}>
        <header class="strip">
          {at === 'page' && <Button kind="quiet" icon={name.icon} class="back" hint={`Back to ${name.label}`} onClick={lobby.hideDocuments}>{name.label}</Button>}
          {narrow ? <Chooser lobby={lobby} catalog={catalog} tabs={tabs} shown={key} /> : <Tabs lobby={lobby} catalog={catalog} tabs={tabs} shown={key} onEnter={() => enter(pane.current!, reading)} />}
          {shown.kind === 'guide' && <OwnWindow lobby={lobby} />}
          {at !== 'whole' && <PlaceButtons at={at} room={room} onChoose={place => lobby.placeDocuments({ place })} />}
          <Button kind="quiet" icon="close" label="Close" class="shut" onClick={lobby.hideDocuments} />
        </header>
        {/* These stand above the page that this covers. */}
        {covers && (
          <>
            <News lobby={lobby} state={state} elsewhere onLeave={lobby.hideDocuments} />
            {problem && <div class="unsaved"><Notice text={problem} onClose={lobby.dismiss} /></div>}
          </>
        )}
        <Pane key={reading} box={pane} reading={reading} title={title} tab={narrow ? undefined : key} scrolls={shown.kind === 'game'}>
          {shown.kind === 'guide'
            ? <GuidePage lobby={lobby} state={state} guide={{ gameId: shown.id, mapId: shown.map, opened: shown.opened, blocked: shown.blocked }} inTab />
            : <Game lobby={lobby} state={state} id={shown.id} map={shown.map} onLeave={covers ? lobby.hideDocuments : undefined} />}
        </Pane>
      </div>
    </section>
  )
}

function Game({ id, ...rest }: { lobby: Lobby; state: State; id: string; map?: string; onLeave?: () => void }) {
  const game = findGame(rest.state.catalog, id)
  return game ? <GameDetail game={game} {...rest} inTab /> : null
}

/** One document. Without a row of tabs it is no panel of one. */
function Pane({ box, reading, title, tab, scrolls, children }: { box: RefObject<HTMLDivElement | null>; reading: string; title: string; tab?: string; scrolls: boolean; children: ComponentChildren }) {
  useReading(box, reading)
  return (
    <div ref={box} class="pane" id="document" role={tab ? 'tabpanel' : 'group'} aria-labelledby={tab && `tab-${tab}`} aria-label={tab ? undefined : title} tabIndex={scrolls ? 0 : undefined}>
      {children}
    </div>
  )
}

const widen = (room: Room, share: number) => document.getElementById('app')!.style.setProperty('--beside', `${share * (room.width - sizes.rail)}rem`)

/** Between the page and the panel. The width follows the hand, and this device keeps it once the hand lets go. */
function Splitter({ lobby, room, share }: { lobby: Lobby; room: Room; share: number }) {
  const [dragged, setDragged] = useState<number | null>(null)
  const { least, most } = shares(room), now = dragged ?? share, percent = (part: number) => Math.round(part * 100)
  const at = (x: number) => shares(room, (document.body.getBoundingClientRect().right - x) / remOf(document) / (room.width - sizes.rail)).share
  const settle = (next: number) => lobby.placeDocuments({ share: shares(room, next).share })
  useLayoutEffect(() => { if (dragged !== null) widen(room, dragged) }, [dragged])
  return (
    <div class={dragged === null ? 'splitter' : 'splitter held'} role="separator" aria-orientation="vertical" tabIndex={0} aria-label="Width of the panel" aria-controls="documents"
      aria-valuemin={percent(least)} aria-valuemax={percent(most)} aria-valuenow={percent(now)} aria-valuetext={`${percent(now)}%`} title="Drag to change the width. Double click for the usual one."
      onPointerDown={event => {
        if (event.button) return
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragged(share)
      }}
      onPointerMove={event => { if (dragged !== null) setDragged(at(event.clientX)) }}
      onLostPointerCapture={() => {
        if (dragged === null) return
        setDragged(null)
        if (dragged !== share) settle(dragged)
      }}
      onDblClick={() => settle(usualShare)}
      onKeyDown={event => {
        const next = { ArrowLeft: share + 0.02, ArrowRight: share - 0.02, Home: least, End: most }[event.key]
        if (next === undefined) return
        event.preventDefault()
        settle(next)
      }} />
  )
}

interface Row { lobby: Lobby; catalog: Catalog; tabs: Tab[]; shown: string }

/** One stop for the keyboard. The arrows go along the row and show what they reach. */
function Tabs({ lobby, catalog, tabs, shown, onEnter }: Row & { onEnter: () => void }) {
  const list = useRef<HTMLDivElement>(null), follows = useRef(false)
  const [dragging, setDragging] = useState(''), [said, setSaid] = useState('')
  const say = (key: string, place: number) => setSaid(`${titleOf(catalog, tabs.find(tab => keyOf(tab) === key)!)}, ${place + 1} of ${tabs.length}`)
  function reveal() {
    const row = list.current, tab = row?.querySelector('[aria-selected=true]')?.parentElement
    if (!row || !tab) return
    const edge = row.getBoundingClientRect(), { left, right } = tab.getBoundingClientRect()
    row.scrollLeft += left < edge.left ? left - edge.left : right > edge.right ? Math.min(right - edge.right, left - edge.left) : 0
  }
  useLayoutEffect(() => {
    reveal()
    const watch = new ResizeObserver(reveal)
    watch.observe(list.current!)
    return () => watch.disconnect()
  }, [shown, tabs])
  // A tab that closes or changes place takes the keyboard with it.
  useLayoutEffect(() => {
    if (!follows.current) return
    follows.current = false
    list.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ preventScroll: true })
  })
  function shut(key: string) {
    follows.current = true
    lobby.closeDocument(key)
  }
  function press(event: KeyboardEvent, key: string, index: number) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key], last = tabs.length - 1
    if (step && event.ctrlKey && event.shiftKey) {
      const to = Math.max(0, Math.min(last, index + step))
      follows.current = true
      lobby.moveDocument(key, to)
      say(key, to)
    } else if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    else if (event.key === 'Enter') onEnter()
    else if (event.key === 'Delete') shut(key)
    else {
      const to = step ? (index + step + tabs.length) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
      if (to === undefined) return
      follows.current = true
      lobby.showDocument(keyOf(tabs[to]!))
    }
    event.preventDefault()
  }
  /** By hand and not with the drag of the browser, because Firefox starts none on a button. */
  function drag(event: PointerEvent, key: string) {
    if (event.button || event.pointerType === 'touch') return
    const from = event.clientX, over = new AbortController(), { signal } = over
    let moved = false, place = -1
    addEventListener('pointermove', ({ clientX, buttons }) => {
      if (!buttons) return end()
      if (!moved && Math.abs(clientX - from) < 6) return
      if (!moved) setDragging(key)
      moved = true
      const row = [...list.current?.querySelectorAll<HTMLElement>('.tab') ?? []], at = row.findIndex(tab => tab.dataset.tab === key)
      // Past the middle of the one beside it, so two of different widths do not keep changing places.
      const middle = (tab?: HTMLElement) => { const { left = 0, width = 0 } = tab?.getBoundingClientRect() ?? {}; return left + width / 2 }
      const to = at > 0 && clientX < middle(row[at - 1]) ? at - 1 : at >= 0 && at < row.length - 1 && clientX > middle(row[at + 1]) ? at + 1 : at
      if (to !== at) lobby.moveDocument(key, place = to)
    }, { signal })
    function end() {
      over.abort()
      setDragging('')
      if (place >= 0) say(key, place)
    }
    addEventListener('pointerup', end, { signal })
    addEventListener('pointercancel', end, { signal })
  }
  return (
    <>
      <div ref={list} class="opened-tabs" role="tablist" aria-label="Open" onWheel={event => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}>
        {tabs.map((tab, index) => {
          const key = keyOf(tab), title = titleOf(catalog, tab)
          return (
            <div key={key} role="presentation" class={`tab${key === shown ? ' shown' : ''}${key === dragging ? ' dragging' : ''}`} data-tab={key} onPointerDown={event => drag(event, key)}
              onMouseDown={event => { if (event.button === 1) event.preventDefault() }} onAuxClick={event => { if (event.button === 1) shut(key) }}>
              <button type="button" role="tab" id={`tab-${key}`} aria-selected={key === shown} aria-controls={key === shown ? 'document' : undefined} aria-describedby="tab-keys" tabIndex={key === shown ? 0 : -1}
                title={title} onClick={() => lobby.showDocument(key)} onKeyDown={event => press(event, key, index)}><Icon name={iconOf(tab)} /><span>{title}</span></button>
              {/* Delete does this for the keyboard, which has one stop in this row. */}
              <button type="button" class="remove" tabIndex={-1} aria-hidden="true" title={`Close ${title}`} onClick={() => shut(key)}><Icon name="close" /></button>
            </div>
          )
        })}
      </div>
      <span id="tab-keys" hidden>Enter goes into it. Delete closes it. Control, Shift and an arrow move it.</span>
      <span class="sr" role="status">{said}</span>
    </>
  )
}

/** Where a row of tabs would show none of them in full: the one in view, and a list of all. */
function Chooser({ lobby, catalog, tabs, shown }: Row) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null)
  const current = tabs.find(tab => keyOf(tab) === shown)!, title = titleOf(catalog, current)
  const close = () => { setOpen(false); button.current?.focus({ preventScroll: true }) }
  useLayoutEffect(() => {
    if (!open) return
    const away = ({ target }: Event) => { if (!box.current?.contains(target as Node)) setOpen(false) }
    addEventListener('pointerdown', away, true)
    addEventListener('focusin', away, true)
    return () => { removeEventListener('pointerdown', away, true); removeEventListener('focusin', away, true) }
  }, [open])
  if (tabs.length < 2) return <p class="chooser"><Icon name={iconOf(current)} /><b>{title}</b></p>
  return (
    <div ref={box} class="chooser" onKeyDown={event => { if (open && event.key === 'Escape') { event.stopPropagation(); close() } }}>
      <button ref={button} type="button" class="button quiet" aria-expanded={open} aria-controls="open-documents" title={`${tabs.length} open`} onClick={() => setOpen(!open)}>
        <Icon name={iconOf(current)} /><b>{title}</b><span class="count">{tabs.length}<span class="sr"> open</span></span><Icon name="down" />
      </button>
      <ul id="open-documents" hidden={!open} aria-label="Open">
        {tabs.map(tab => {
          const key = keyOf(tab), title = titleOf(catalog, tab)
          return (
            <li key={key}>
              <button type="button" aria-current={key === shown ? 'true' : undefined} onClick={() => { lobby.showDocument(key); close() }}><Icon name={iconOf(tab)} /><span>{title}</span></button>
              <button type="button" class="remove" aria-label={`Close ${title}`} title={`Close ${title}`} onClick={() => { lobby.closeDocument(key); button.current?.focus({ preventScroll: true }) }}><Icon name="close" /></button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
