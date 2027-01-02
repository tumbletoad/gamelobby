import { render, type ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Game, Settings } from '../../sdk/index'
import { keyOf, placeIn as spotFor, shownIn } from '../documents'
import { choicesAsSections, guideDocument, hasGuide, mapParts, type Guide, type Section as Written } from '../guide'
import { playsIn, type Lobby, type State } from '../lobby'
import { themeOf } from '../profile'
import { findGame, type GameMap } from '../rules'
import { followScale, remOf, roomIn } from '../scale'
import { Button, Notice } from './controls'
import { keyName } from './keys'
import { placeIn, places, useReading } from './reading'

/** Whether the guide lies over the page instead of beside it. The same width as in its styles, which look at the page too. */
export const covering = () => document.body.getBoundingClientRect().width < 67.5 * remOf(document)

/** Opens the guide of a game, on one map or on all of them. Nothing for a game without one. */
export function GuideButton({ lobby, state: { guide, documents, profile, room, selfId }, game, map, kind = 'quiet' }: { lobby: Lobby; state: State; game: Game; map?: GameMap; kind?: 'plain' | 'quiet' }) {
  if (!hasGuide(game, map)) return null
  const beside = playsIn(room, selfId), tab = documents.open ? shownIn(documents) : undefined
  const open = beside ? !!guide && !guide.page && guide.gameId === game.id && guide.mapId === map?.id : !!tab && keyOf(tab) === keyOf({ kind: 'guide', id: game.id }) && tab.map === map?.id
  // The host has seconds to stop the next round, and a guide in front would hide that. What is open already keeps those in view.
  const late = () => !open && !tab && !guide?.page && !!room && room.hostId === selfId && room.advanceAt !== undefined && (beside ? covering() : spotFor(profile.documents?.place ?? 'window', roomIn(document)) !== 'side')
  return <Button kind={kind} icon="book" hint="Guide" class="to-guide" disabled={late()} expanded={open}
    onClick={() => open ? beside ? lobby.closeGuide() : lobby.hideDocuments() : !late() && lobby.openGuide(game.id, map?.id)}>Guide</Button>
}

/** Moves the guide to a window that can stand on another screen. */
export const OwnWindow = ({ lobby }: { lobby: Lobby }) => matchMedia('(hover: hover) and (pointer: fine)').matches
  ? <Button kind="quiet" icon="window" class="own-window" hint="Read it in a window of its own, for example on a second screen" onClick={() => lobby.detachGuide(placeIn(document.querySelector('.guide .reading')!))}>Own window</Button> : null

/** A notice above the text moves all of it, and the reader along with it. */
const below = (reading: Element, node: Element) => node.getBoundingClientRect().top - reading.getBoundingClientRect().top
function inView(node: Element, reading: Element) {
  const { top, bottom } = node.getBoundingClientRect(), edge = reading.getBoundingClientRect()
  return bottom > edge.top && top < edge.bottom
}

/** Beside a round, or over all of it where there is no room for both. */
export function GuidePanel({ lobby, state, guide }: { lobby: Lobby; state: State; guide: Guide }) {
  // A mark for the styles. Safari forgets to look again when `:has` no longer holds, and would keep the page hidden. It goes before anything asks for the keyboard.
  useLayoutEffect(() => {
    const app = document.getElementById('app')!
    app.classList.add('reading-guide')
    return () => app.classList.remove('reading-guide')
  }, [])
  const box = useRef<HTMLElement>(null)
  // The round can begin while the player reads in the lobby, and they read on.
  useReading(box, `${keyOf({ kind: 'guide', id: guide.gameId })}/${guide.opened}`, false)
  return (
    <aside ref={box} class="guide-panel" aria-label="Guide" tabIndex={-1} onKeyDown={event => event.key === 'Escape' && lobby.closeGuide()}>
      <GuidePage lobby={lobby} state={state} guide={guide}>
        <OwnWindow lobby={lobby} />
        <Button kind="quiet" icon="close" label="Close guide" onClick={lobby.closeGuide} />
      </GuidePage>
    </aside>
  )
}

/** Keeps the other window up to date with this one. */
export function GuideWindow({ lobby, state, guide, page }: { lobby: Lobby; state: State; guide: Guide; page: Window }) {
  const document = guideDocument(page)
  useLayoutEffect(() => {
    if (!document) return
    document.documentElement.dataset.theme = themeOf(state.profile)
    document.title = `${findGame(state.catalog, guide.gameId)?.name ?? 'Game'} guide · GameLobby`
    render(<GuidePage lobby={lobby} state={state} guide={guide} />, document.body)
    // As in the panel, the keys read on and Escape closes it. This also holds after the window loads again.
    if (document.activeElement === document.body) document.querySelector<HTMLElement>('.reading')?.focus({ preventScroll: true })
    document.onkeydown = event => { if (event.key === 'Escape') page.close() }
  })
  // It can stand on another screen than the lobby. Loaded again, it has another document.
  useLayoutEffect(() => document && followScale(page, state.profile.scale), [document, state.profile.scale])
  // Carry the panel's position across once, when we first detach the guide.
  // After a reload the party might already be reading about another map.
  useLayoutEffect(() => {
    if (guide.place && document) document.querySelector('link[rel=stylesheet]')?.addEventListener('load', () => places(document)[guide.place!]?.scrollIntoView())
  }, [page])
  return null
}

/** The guide itself. Without children, which are the buttons beside its name, it is the page of a window. In a tab its name scrolls along, because the tab has it too. */
export function GuidePage({ lobby, state, guide, inTab, children }: { lobby: Lobby; state: State; guide: Guide; inTab?: boolean; children?: ComponentChildren }) {
  const whole = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null)
  const game = findGame(state.catalog, guide.gameId)
  // The party can choose something else while the player reads. This is how they had it until now.
  const last = body.current?.parentElement, active = last?.ownerDocument.activeElement as HTMLElement | null | undefined, keyboard = !!active && whole.current!.contains(active)
  // What has the keyboard, if the player can see it, and otherwise what stands at the top. At the start of the guide nothing does yet. At the end they can read anything in view, because the last parts never reach the top.
  const atEnd = !!last && last.scrollTop > 0 && last.scrollTop + last.clientHeight >= last.scrollHeight - 1
  const spots = last ? [active && body.current!.contains(active) && inView(active, last) && active, last.scrollTop > 0 && places(last)[placeIn(last)], ...atEnd ? places(last).slice(placeIn(last) + 1).filter(node => node.matches('li')) : []]
    .filter(node => !!node).map(node => ({ node, from: below(last!, node) })) : []
  useLayoutEffect(() => {
    const now = body.current?.parentElement
    if (!now) return
    // What they read stays under their eyes. When that is gone, the guide starts again.
    const spot = spots.find(({ node }) => node.isConnected)
    const moved = spot ? below(now, spot.node) - spot.from : 0
    if (moved) now.scrollBy(0, moved)
    else if (!spot && spots.length) now.scrollTo(0, 0)
    // The keyboard stays in the guide too, where Escape closes it. A part that changes places loses it.
    if (keyboard && !whole.current!.contains(now.ownerDocument.activeElement)) (active.isConnected ? active : now).focus({ preventScroll: true })
  })
  if (!game) return null
  const chosen = game.maps.find(({ id }) => id === guide.mapId)
  const values = lobby.localSettings(game.id)
  const shared = [...game.guide ?? [], ...choicesAsSections(game.settings)].map(section =>
    ({ id: '', name: section.title, part: <Section section={section} level={2} game={game} values={values} /> }))
  const maps = mapParts(game, chosen, state.room).map(({ id, name, image, mode, description, sections }) => ({ id, name, part: (
    <section class="this-map">
      {inTab && <img class="scene" src={image} alt="" loading="lazy" />}
      <p class="tag">{mode ? `${chosen ? 'On this map' : 'This map'} in ${mode}` : chosen ? 'On this map' : 'Map'}</p>
      <h2 tabIndex={-1}>{name}</h2>
      {description && <p>{description}</p>}
      {sections.map((section, index) => <Section key={section.id ? `choice/${section.id}` : `${index}/${section.title}`} section={section} level={3} game={game} values={values} />)}
    </section>
  ) }))
  // How to play comes first, and then what a map asks for.
  const parts = (hasGuide(game, chosen) ? [shared, maps] : [])
    // A part that remains is the same one, wherever it ends up.
    .flatMap(group => group.map((part, index) => ({ ...part, key: part.id ? `map/${part.id}` : `${index}/${part.name}` })))
  function jump(index: number) {
    const part = body.current!.children[index]!
    part.scrollIntoView({ block: 'start' })
    part.querySelector<HTMLElement>('h2')!.focus({ preventScroll: true })
  }
  const title = <header><h1>{game.name} <span>guide</span></h1>{children}</header>
  return (
    <div ref={whole} class={inTab ? 'guide in-tab' : 'guide'}>
      {!inTab && title}
      {guide.blocked && !guide.page && <Notice text="Your browser blocked the window. Allow pop-ups for this page, then try again." />}
      {/* Another game starts at the top, and so does what the player opens. What the party chooses leaves the reader where they are. */}
      <div key={`${game.id}/${guide.opened}`} class="reading" role="region" aria-label="Contents" tabIndex={0}>
        {inTab && title}
        {parts.length > 2 && (
          <nav aria-label="Sections">{parts.map(({ key, name }, index) => <button key={key} type="button" onClick={() => jump(index)}>{name}</button>)}</nav>
        )}
        <div ref={body} class="parts">
          {parts.map(({ key, part }) => <div key={key}>{part}</div>)}
          {!parts.length && <p class="note">{game.name} has no guide{chosen && ` for ${chosen.name}`}.</p>}
        </div>
      </div>
    </div>
  )
}

function Section({ section: { title, text, entries = [] }, level, game, values }: { section: Written; level: 2 | 3; game: Game; values: Settings }) {
  const Title = `h${level}` as 'h2', Name = `h${level + 1}` as 'h3'
  const fields = game.localSettings
  return (
    <section>
      <Title tabIndex={-1}>{title}</Title>
      {text && <p>{text}</p>}
      {entries.length > 0 && (
        <ul class={entries.some(({ image }) => image) ? 'entries pictured' : 'entries'}>
          {entries.map(({ id, name, text, image, uses = [] }) => (
            <li key={id === undefined ? name : `option/${id}`}>
              {image && <img src={image} alt="" />}
              <Name>{name}</Name>
              <div>
                <p>{text}</p>
                {uses.length > 0 && (
                  <dl>
                    {uses.map(({ key, text }, index) => {
                      const field = fields.find(({ id }) => id === key)
                      return field && <div key={index}><dt><kbd title={field.label}>{keyName(String(values[key] ?? field.default))}</kbd></dt><dd>{text}</dd></div>
                    })}
                  </dl>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
