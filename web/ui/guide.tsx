import { render, type ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Game, Settings } from '../../sdk/index'
import { choicesAsSections, hasGuide, mapParts, type Guide, type Section as Written } from '../guide'
import type { Lobby, State } from '../lobby'
import { findGame, type GameMap } from '../rules'
import { Button, Notice } from './controls'
import { keyName } from './keys'

/** Whether the guide lies over the page instead of beside it. The same width as in its styles. */
export const covering = () => matchMedia('(max-width: 1079.98px)')

/** Opens the guide of a game, on one map or on all of them. Nothing for a game without one. */
export function GuideButton({ lobby, state: { guide, room, selfId }, game, map }: { lobby: Lobby; state: State; game: Game; map?: GameMap }) {
  if (!hasGuide(game, map)) return null
  const open = !!guide && !guide.page && guide.gameId === game.id && guide.mapId === map?.id
  // The host has seconds to stop the next round, and a guide in front would hide that.
  const late = !open && !!room && room.hostId === selfId && room.advanceAt !== undefined && covering().matches
  return <Button kind="quiet" icon="book" hint="Guide" class="to-guide" disabled={late} expanded={open} onClick={() => open ? lobby.closeGuide() : lobby.openGuide(game.id, map?.id)}>Guide</Button>
}

/** The parts and entries of a guide. The panel and the window have the same ones, whatever their width. */
const places = (page: ParentNode) => [...page.querySelectorAll('.parts > div, .this-map > section, .parts li')]
/** The last one that begins at the top of the guide or above it. The first one is its start. */
function placeIn(reading: Element) {
  const edge = reading.getBoundingClientRect().top
  // A part keeps some distance when the player jumps to it.
  return Math.max(0, places(reading).filter(node => node.getBoundingClientRect().top <= edge + 17).length - 1)
}
/** A notice above the text moves all of it, and the reader along with it. */
const below = (reading: Element, node: Element) => node.getBoundingClientRect().top - reading.getBoundingClientRect().top
function inView(node: Element, reading: Element) {
  const { top, bottom } = node.getBoundingClientRect(), edge = reading.getBoundingClientRect()
  return bottom > edge.top && top < edge.bottom
}

/** Beside the lobby or a round, or over all of it where there is no room for both. */
export function GuidePanel({ lobby, state, guide }: { lobby: Lobby; state: State; guide: Guide }) {
  // A mark for the styles. Safari forgets to look again when `:has` no longer holds, and would keep the page hidden. It goes before anything asks for the keyboard.
  useLayoutEffect(() => {
    const app = document.getElementById('app')!
    app.classList.add('reading-guide')
    return () => app.classList.remove('reading-guide')
  }, [])
  return (
    <aside class="guide-panel" aria-label="Guide" tabIndex={-1} onKeyDown={event => event.key === 'Escape' && lobby.closeGuide()}>
      <GuidePage lobby={lobby} state={state} guide={guide}>
        {matchMedia('(hover: hover) and (pointer: fine)').matches && <Button kind="quiet" icon="window" onClick={() => lobby.detachGuide(placeIn(document.querySelector('.guide-panel .reading')!))}>Open in a window</Button>}
        <Button kind="quiet" icon="close" label="Close guide" onClick={lobby.closeGuide} />
      </GuidePage>
    </aside>
  )
}

/** Keeps the other window up to date with this one. */
export function GuideWindow({ lobby, state, guide, page }: { lobby: Lobby; state: State; guide: Guide; page: Window }) {
  useLayoutEffect(() => {
    const { document } = page
    document.documentElement.dataset.theme = state.profile.theme
    document.title = `${findGame(state.catalog, guide.gameId)?.name ?? 'Game'} guide · GameLobby`
    render(<GuidePage lobby={lobby} state={state} guide={guide} />, document.body)
    // As in the panel, the keys read on and Escape closes it. This also holds after the window loads again.
    if (document.activeElement === document.body) document.querySelector<HTMLElement>('.reading')?.focus({ preventScroll: true })
    document.onkeydown = event => { if (event.key === 'Escape') page.close() }
  })
  // Without its styles the window has nothing that scrolls.
  useLayoutEffect(() => {
    if (guide.place) page.document.querySelector('link[rel=stylesheet]')?.addEventListener('load', () => places(page.document)[guide.place!]?.scrollIntoView())
  }, [page])
  return null
}

/** The guide itself. Without children, which are the buttons of the panel, it is the page of a window. */
export function GuidePage({ lobby, state, guide, children }: { lobby: Lobby; state: State; guide: Guide; children?: ComponentChildren }) {
  const whole = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null)
  const game = findGame(state.catalog, guide.gameId)
  // The party can choose something else while the player reads. This is how they had it until now.
  const last = body.current?.parentElement, active = last?.ownerDocument.activeElement as HTMLElement | null | undefined, keyboard = !!active && whole.current!.contains(active)
  // What has the keyboard, if the player can see it, and otherwise what stands at the top. At the start of the guide nothing does yet.
  const spots = last ? [active && body.current!.contains(active) && inView(active, last) && active, last.scrollTop > 0 && places(last)[placeIn(last)]]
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
  const maps = mapParts(game, chosen, state.room).map(({ id, name, mode, description, sections }) => ({ id, name, part: (
    <section class="this-map">
      <p class="tag">{mode ? `${chosen ? 'On this map' : 'This map'} in ${mode}` : chosen ? 'On this map' : 'Map'}</p>
      <h2 tabIndex={-1}>{name}</h2>
      {description && <p>{description}</p>}
      {sections.map((section, index) => <Section key={section.id ? `choice/${section.id}` : `${index}/${section.title}`} section={section} level={3} game={game} values={values} />)}
    </section>
  ) }))
  // How to win this round comes first. Someone who only looks around reads about the game first.
  const parts = (hasGuide(game, chosen) ? chosen ? [maps, shared] : [shared, maps] : [])
    // A part that remains is the same one, wherever it ends up.
    .flatMap(group => group.map((part, index) => ({ ...part, key: part.id ? `map/${part.id}` : `${index}/${part.name}` })))
  function jump(index: number) {
    const part = body.current!.children[index]!
    part.scrollIntoView({ block: 'start' })
    part.querySelector<HTMLElement>('h2')!.focus({ preventScroll: true })
  }
  return (
    <div ref={whole} class="guide">
      <header>
        <h1>{game.name} <span>guide</span></h1>
        {children}
      </header>
      {children && guide.blocked && <Notice text="Your browser blocked the window. Allow pop-ups for this page, then try again." />}
      {/* Another game starts at the top, and so does what the player opens. What the party chooses leaves the reader where they are. */}
      <div key={`${game.id}/${guide.opened}`} class="reading" role="region" aria-label="Contents" tabIndex={0}>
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
