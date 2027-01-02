import { render, type ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Game, GuideSection, Settings } from '../../sdk/index'
import { choicesAsSections, hasGuide, mapParts, type Guide } from '../guide'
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
const places = (page: Document) => [...page.querySelectorAll('.parts > div, .this-map > section, .parts li')]
/** The last one that begins at the top of the panel or above it. The first one is the start of the guide. */
function placeInPanel() {
  const edge = Math.max(...[...document.querySelectorAll('.guide-panel .guide, .guide-panel .reading')].map(node => node.getBoundingClientRect().top))
  // A part keeps some distance when the player jumps to it.
  return Math.max(0, places(document).filter(node => node.getBoundingClientRect().top <= edge + 17).length - 1)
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
        {matchMedia('(hover: hover) and (pointer: fine)').matches && <Button kind="quiet" icon="window" onClick={() => lobby.detachGuide(placeInPanel())}>Open in a window</Button>}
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
  })
  // Without its styles the window has nothing that scrolls.
  useLayoutEffect(() => {
    if (guide.place) page.document.querySelector('link[rel=stylesheet]')?.addEventListener('load', () => places(page.document)[guide.place!]?.scrollIntoView())
  }, [page])
  return null
}

/** The guide itself. Without children, which are the buttons of the panel, it is the page of a window. */
export function GuidePage({ lobby, state, guide, children }: { lobby: Lobby; state: State; guide: Guide; children?: ComponentChildren }) {
  const body = useRef<HTMLDivElement>(null)
  const game = findGame(state.catalog, guide.gameId)
  // In a low window the guide scrolls as a whole, so it does not start at the top by itself.
  useLayoutEffect(() => { body.current?.closest('.guide')?.scrollTo(0, 0) }, [guide.gameId, !guide.mapId])
  if (!game) return null
  const chosen = game.maps.find(({ id }) => id === guide.mapId)
  const values = lobby.localSettings(game.id)
  const shared = [...game.guide ?? [], ...choicesAsSections(game.settings)].map(section =>
    ({ name: section.title, part: <Section section={section} level={2} game={game} values={values} /> }))
  const maps = mapParts(game, chosen, state.room).map(({ name, mode, description, sections }) => ({ name, part: (
    <section class="this-map">
      <p class="tag">{mode ? `${chosen ? 'On this map' : 'This map'} in ${mode}` : chosen ? 'On this map' : 'Map'}</p>
      <h2 tabIndex={-1}>{name}</h2>
      {description && <p>{description}</p>}
      {sections.map((section, index) => <Section key={index} section={section} level={3} game={game} values={values} />)}
    </section>
  ) }))
  // How to win this round comes first. Someone who only looks around reads about the game first.
  const parts = hasGuide(game, chosen) ? chosen ? [...maps, ...shared] : [...shared, ...maps] : []
  function jump(index: number) {
    const part = body.current!.children[index]!
    part.scrollIntoView({ block: 'start' })
    part.querySelector<HTMLElement>('h2')!.focus({ preventScroll: true })
  }
  return (
    <div class="guide">
      <header>
        <h1>{game.name} <span>guide</span></h1>
        {children}
      </header>
      {children && guide.blocked && <Notice text="Your browser blocked the window. Allow pop-ups for this page, then try again." />}
      {/* Another game, or all of it instead of one map, starts at the top. Another map leaves the reader where they are. */}
      <div key={`${game.id}/${!guide.mapId}`} class="reading" role="region" aria-label="Contents" tabIndex={0}>
        {parts.length > 2 && (
          <nav aria-label="Sections">{parts.map(({ name }, index) => <button key={index} type="button" onClick={() => jump(index)}>{name}</button>)}</nav>
        )}
        <div ref={body} class="parts">
          {parts.map(({ name, part }, index) => <div key={`${index}/${name}`}>{part}</div>)}
          {!parts.length && <p class="note">{game.name} has no guide{chosen && ` for ${chosen.name}`}.</p>}
        </div>
      </div>
    </div>
  )
}

function Section({ section: { title, text, entries = [] }, level, game, values }: { section: GuideSection; level: 2 | 3; game: Game; values: Settings }) {
  const Title = `h${level}` as 'h2', Name = `h${level + 1}` as 'h3'
  const fields = game.localSettings
  return (
    <section>
      <Title tabIndex={-1}>{title}</Title>
      {text && <p>{text}</p>}
      {entries.length > 0 && (
        <ul class={entries.some(({ image }) => image) ? 'entries pictured' : 'entries'}>
          {entries.map(({ name, text, image, uses = [] }) => (
            <li key={name}>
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
