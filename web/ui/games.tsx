import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { RefObject } from 'preact'
import type { Game, InputMethod, Platform } from '../../sdk/index'
import type { Lobby, State } from '../lobby'
import { arrange, facets, fitsGroup, laidOut, lately, matches, noFilters, options, shelved, silentGames, sorts, successors, toggled, type Filters, type Shelf, type SortId, type Tab, type View } from '../library'
import { megabytes, partySize } from '../rules'
import { GameCard, wholeCard } from './card'
import { Confirm } from './confirm'
import { Button, Notice } from './controls'
import { GameDetail, useChoosing } from './detail'
import { Shares, strangers } from './downloads'
import type { Choosing } from './game'
import { Icon } from './icons'
import { iconsOf } from './marks'
import { isLocked } from './queue'

const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`
const groups = [1, 2, 3, 4, 5, 6, 8, 12, 16], rounds = [5, 10, 20, 45], sizes = [25, 50, 100]

export function Games({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, profile, problem, room, view, kept, desktop } = state
  const [picked, setPicked] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const shelf: Shelf = { favorites: profile.favorites, kept, played: lastPlayed(state) }
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'home', label: 'Home' },
    { id: 'favorites', label: 'Favorites', count: shelved(games, 'favorites', shelf).length },
    // The app holds every game from the start, so there is nothing to keep apart.
    ...desktop ? [] : [{ id: 'cached' as const, label: 'Installed', count: state.keptBytes === null ? undefined : shelved(games, 'cached', shelf).length }],
    { id: 'explore', label: 'Explore', count: games.length }
  ]
  const [ways, question] = useChoosing(lobby, state)
  const choosing: Choosing | null = ways && { ...ways, choose(game, map) {
    ways.choose(game, map)
    if (map && room && isLocked(room)) setPicked(game.id)
  } }
  useLayoutEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || (event.target as Element).closest('input, select, textarea, dialog')) return
      event.preventDefault()
      search.current?.focus()
    }
    addEventListener('keydown', find)
    return () => removeEventListener('keydown', find)
  }, [])

  useEffect(() => {
    if (desktop) return
    void lobby.takeStock()
    // Another window can change the files too.
    addEventListener('focus', lobby.takeStock)
    return () => removeEventListener('focus', lobby.takeStock)
  }, [])

  // Whoever types on the first tab wants to find something, and that tab has no list of its own.
  const type = (text: string) => lobby.browse({ text, ...view.tab === 'home' && text.trim() && { tab: 'explore' } })
  const shared = { lobby, state, choosing, shelf }
  const page = useRef<HTMLDivElement>(null)
  useFocusStays(page)
  useFilterFocus(page)
  const waiting = room?.queue.slice(1).filter(({ gameId }) => gameId === picked).length ?? 0, later = games.find(({ id }) => id === picked)
  return (
    <div class="scroll" ref={page}><div class={games.length === 1 ? 'page library one' : 'page library'}>
      <header class="browse">
        <h1 tabIndex={-1}>Games</h1>
        <nav class="tabs" aria-label="Games">
          {tabs.map(({ id, label, count }) => (
            <button key={id} type="button" aria-current={view.tab === id ? 'true' : undefined} onClick={() => lobby.browse({ tab: id, ...id === 'home' && { text: '' } })}>
              {label}{/* One game is no number worth reading on every tab. */}{count !== undefined && games.length > 1 && <span>{count}</span>}
            </button>
          ))}
        </nav>
        <label class="search"><Icon name="search" /><input ref={search} class="field" type="search" aria-label="Search games" placeholder="Search games, maps and tags" autocomplete="off" spellcheck={false}
          value={view.text} onInput={event => type(event.currentTarget.value)} /></label>
      </header>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      {state.fleeting && !desktop && <Notice mistake={false} text="This browser may keep downloads only until you close this window." />}
      {!games.length ? <p class="lead">This host has no games installed.</p>
        : view.tab === 'home' ? games.length > 1 ? <Home {...shared} /> : <GameDetail game={games[0]!} lobby={lobby} state={state} /> : <List {...shared} tab={view.tab} />}
      {/* A press on a card during a round changes only a few words on it, so they are said aloud. */}
      <p class="sr" role="status">{later && waiting > 0 && `${later.name} is in the queue${waiting > 1 ? ` ${waiting} times` : ''}.`}</p>
    </div>
    {question}
    </div>
  )
}

/** A press can remove its own button, or the whole game around it, and so can a smaller window. Whoever was on it goes on with the same game, or on the one that takes its place.
 *  It only sees what the part that calls it draws anew, so each part that takes games away calls it for itself. */
function useFocusStays(page: RefObject<HTMLDivElement | null>) {
  const from = page.current?.contains(document.activeElement) ? document.activeElement : null
  const game = from?.closest('[data-game]'), places = [from?.closest('.map'), from?.closest('.game-page'), game]
  const list = game?.closest('.cards'), at = game && list ? [...list.children].indexOf(game) : 0
  // A whole section can leave with its games.
  if (game) places.push(...successors([...page.current!.querySelectorAll('.cards')].map(list => [...list.children]), game))
  useLayoutEffect(() => {
    // A question that closed has its own way back.
    if (!from || document.activeElement !== document.body || from.closest('dialog')?.isConnected === false) return
    const id = game?.getAttribute('data-game'), again = id && page.current?.querySelector(`[data-game="${CSS.escape(id)}"]`)
    // Every game that showed can make way for others, and then one of those is next.
    const shown = id && list?.isConnected ? [...list.querySelectorAll('[data-game]')] : [], other = id ? shown[Math.min(at, shown.length - 1)] ?? page.current?.querySelector('.cards [data-game]') : null
    const button = [...places.slice(0, 3), again, ...places.slice(3), other].map(place => place && place.isConnected && place.querySelector<HTMLElement>('h2 button, h3 button, button:not(:disabled)')).find(Boolean)
      || page.current?.querySelector<HTMLElement>('.empty button') || document.querySelector<HTMLElement>('.library .tabs [aria-current]')
    if (!button) return
    button.focus({ preventScroll: true })
    if (again || button.matches(':focus-visible')) wholeCard(button)
  })
}

/** The filters fold away behind their button, or come out again, without anything new on the page. */
function useFilterFocus(page: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    let last: Element | null = null
    const box = page.current!
    const follow = (event: FocusEvent) => { last = event.target as Element }
    const watch = new ResizeObserver(() => {
      const at = document.activeElement
      if (!last?.isConnected || last.checkVisibility() || at !== document.body && at !== last) return
      box.querySelector<HTMLElement>(last.closest('aside') ? '.bar .refine' : 'aside.refine')?.focus({ preventScroll: true })
    })
    box.addEventListener('focusin', follow)
    watch.observe(box)
    return () => { box.removeEventListener('focusin', follow); watch.disconnect() }
  }, [])
}

/** When this device last finished a round of a game. */
export function lastPlayed({ rounds, catalog }: State): Record<string, number> {
  const played: Record<string, number> = {}
  for (const { game, at } of rounds) {
    const id = catalog.games.find(({ name }) => name === game)?.id
    if (id) played[id] = Math.max(played[id] ?? 0, at)
  }
  return played
}

type Parts = { lobby: Lobby; state: State; choosing: Choosing | null; shelf: Shelf }

/** One section of the first page. Its games are in their order, and `find` is what the full list shows. */
interface Section { id: string; title: string; games: Game[]; rows: number; tab?: Tab; note?: (game: Game) => string; find?: Partial<View> }

/** How many cards stand beside each other, as the styles of the grid have it. The first look comes before anything is drawn. */
function useColumns() {
  const ruler = useRef<HTMLDivElement>(null), [columns, setColumns] = useState(0)
  useLayoutEffect(() => {
    const measure = () => setColumns(getComputedStyle(ruler.current!).gridTemplateColumns.split(' ').length)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(ruler.current!)
    return () => watch.disconnect()
  }, [])
  return [ruler, columns] as const
}

const playedNote = (shelf: Shelf) => ({ id }: Game) => shelf.played[id] ? `played ${lately(shelf.played[id])}` : ''

/** A little of every list. Each game stands in the first section it belongs to, so the ones below show something else. */
function Home({ lobby, state, choosing, shelf }: Parts) {
  const { catalog: { games }, profile, room, desktop } = state
  const [ruler, columns] = useColumns(), box = useRef<HTMLDivElement>(null)
  useFocusStays(box)
  // A star pressed here counts at once, but moves nothing on this page until the next visit.
  const [favorites] = useState(profile.favorites)
  const party = partySize(room)
  const by = (sort: SortId, from = games) => arrange(from, { sort, down: sorts[sort].down }, shelf)
  const sections: (Section | false)[] = [
    { id: 'again', title: 'Play again', rows: 1, games: by('played').filter(({ id }) => shelf.played[id]), note: playedNote(shelf), find: { sort: 'played', down: true } },
    { id: 'favorites', title: 'Favorites', rows: 1, games: shelved(games, 'favorites', { ...shelf, favorites }).sort((a, b) => favorites.indexOf(b.id) - favorites.indexOf(a.id)), tab: 'favorites' },
    !desktop && { id: 'here', title: 'Installed', rows: 1, games: by('played', shelved(games, 'cached', shelf)), tab: 'cached', note: playedNote(shelf) },
    party > 1 && { id: 'fits', title: `Fits your party of ${party}`, rows: 1, games: by('released').filter(game => fitsGroup(game, party)), find: { seats: party } },
    { id: 'new', title: 'New', rows: 3, games: by('released').filter(game => game.released), find: { sort: 'released', down: true } },
    // Only when no game says when it came.
    !games.some(game => game.released) && { id: 'all', title: 'All games', rows: 3, games }
  ]
  const card = (game: Game, lead = 0, note?: string) => <GameCard key={game.id} game={game} lobby={lobby} state={state} choosing={choosing} lead={lead} note={note} />
  const few = games.length <= 6, above = new Set<Game>()
  // A small library stands here as it is, in the order of the host. The first one leads when that leaves no gap.
  const { shown, span, flat } = laidOut(games.length, columns, 3, true), whole = shown === games.length ? span : 0
  return (
    <div class="home" ref={box}>
      <div class="cards" ref={ruler} aria-hidden="true" />
      {columns > 0 && few && <ul class={whole && flat ? 'cards flat' : 'cards'} aria-label="Games">{games.map((game, index) => card(game, index ? 0 : whole))}</ul>}
      {columns > 0 && !few && sections.map(section => {
        if (!section) return
        const { id, title, games: all, rows, tab = 'explore', note, find } = section, rest = all.filter(game => !above.has(game))
        if (!rest.length) return
        // One column has room for a few of each.
        const { shown, span, flat } = laidOut(rest.length, columns, columns < 2 ? rows + 1 : rows, !above.size), closed = !!profile.folded?.includes(id)
        for (const game of rest.slice(0, shown)) above.add(game)
        return (
          // A section with too few games for a row leaves the rest of it to the next one.
          <section key={id} class="shelf" style={!span && shown < columns ? { gridColumn: `span ${shown}` } : undefined} aria-labelledby={`shelf-${id}`}>
            <header>
              <h2><button type="button" id={`shelf-${id}`} aria-expanded={!closed} aria-controls={`games-${id}`} onClick={() => lobby.fold(id, !closed)}><Icon name="down" />{title}</button></h2>
              {/* What is new has no end, so its number would only count the library. */}
              {id !== 'new' && <small>{all.length}</small>}
              <button type="button" class="reset" aria-label={`See all: ${title}`} onClick={() => lobby.browse({ ...noFilters, tab, ...find })}>See all</button>
            </header>
            <ul id={`games-${id}`} class={flat ? 'cards flat' : 'cards'} hidden={closed}>{!closed && rest.slice(0, shown).map((game, index) => card(game, index ? 0 : span, note?.(game)))}</ul>
          </section>
        )
      })}
    </div>
  )
}

function List({ lobby, state, choosing, shelf, tab }: Parts & { tab: Tab }) {
  const { catalog: { games }, view, room, desktop } = state
  const [filtering, setFiltering] = useState(false)
  const all = shelved(games, tab, shelf)
  const found = arrange(all.filter(game => matches(game, view)), view, shelf, tab === 'cached')
  const cached = tab === 'cached'
  const nameOf = (sort: SortId) => (cached || desktop) && sort === 'size' ? 'Size' : sorts[sort].label
  // One game needs no filters. The tabs of a larger library all look the same.
  const few = games.length < 2
  const chips = active(view), silent = silentGames(all, view)
  const note = cached ? playedNote(shelf) : undefined

  // The first look takes a moment, and until then nobody knows.
  if (!all.length && cached && state.keptBytes === null) return null
  if (!all.length) return (
    <>
      {cached && !!state.keptBytes && <Storage games={all} lobby={lobby} state={state} />}
      <div class="empty">
        <Icon name={cached ? 'download' : 'star'} />
        <h2>{!cached ? 'No favorites yet' : state.keptBytes ? 'No game from this host on this device yet' : 'Nothing on this device yet'}</h2>
        <p>{cached ? 'A game you play or download stays here, so it opens faster next time.' : 'Press the star beside a game and it stays here.'}</p>
        <Button onClick={() => lobby.browse({ tab: 'explore' })}>Explore games</Button>
      </div>
    </>
  )
  return (
    <div class={few ? 'finder few' : 'finder'}>
      {!few && <Refine games={all} view={view} party={partySize(room)} lobby={lobby} open={filtering} sized={desktop ? 'Size' : 'Download'} />}
      <div class="results">
        {cached && <Storage games={all} lobby={lobby} state={state} />}
        {!few && (
          <div class="bar">
            <p role="status">{found.length === all.length ? count(all.length, 'game') : `${found.length} of ${count(all.length, 'game')}`}</p>
            <button type="button" class="button quiet refine" aria-expanded={filtering} onClick={() => setFiltering(on => !on)}><Icon name="filter" /><span>Filters{chips.length ? ` (${chips.length})` : ''}</span></button>
            <label><span>Sort by </span><select aria-label="Sort by" class="field" value={view.sort} onChange={event => { const sort = event.currentTarget.value as SortId; lobby.browse({ sort, down: sorts[sort].down }) }}>
              {(Object.keys(sorts) as SortId[]).map(id => <option key={id} value={id}>{nameOf(id)}</option>)}
            </select></label>
            <button type="button" class="button quiet turn" aria-label={view.down ? 'Descending' : 'Ascending'} title={view.down ? 'Descending' : 'Ascending'} onClick={() => lobby.browse({ down: !view.down })}>
              <i class={view.down ? 'down' : 'up'}><Icon name="down" /></i>
            </button>
          </div>
        )}
        {chips.length > 0 && <Chips chips={chips} lobby={lobby} />}
        {found.length ? (
          <ul class="cards" aria-label="Games">{found.map(game => <GameCard key={game.id} game={game} lobby={lobby} state={state} choosing={choosing} filters={view} note={note?.(game)} lead={games.length === 1 ? 1 : 0} />)}</ul>
        ) : (
          <div class="empty">
            <Icon name="search" />
            <h2>No game fits all of this</h2>
            <Loosen games={all} everywhere={games} chips={chips} view={view} lobby={lobby} tab={tab} />
          </div>
        )}
        {/* What a game leaves out is no answer to a filter. Nobody should have to guess that it is there. */}
        {silent.count > 0 && (
          <p class="silent">
            <span>{view.unsaid ? `Also shows ${count(silent.count, 'game')} that ${silent.count > 1 ? 'do' : 'does'} not say ${silent.about}.` : `${silent.count} more ${silent.count > 1 ? 'games do' : 'game does'} not say ${silent.about}.`}</span>
            <button type="button" class="reset" onClick={() => lobby.browse({ unsaid: !view.unsaid })}>{view.unsaid ? 'Leave out' : 'Show'}</button>
          </p>
        )}
      </div>
    </div>
  )
}

/** How much room the games take here, which ones take it, and a way to get all of it back. */
function Storage({ games, lobby, state: { kept, keptBytes, saving } }: { games: Game[]; lobby: Lobby; state: State }) {
  const [failed, setFailed] = useState(false)
  // Games can share files, so what each of them holds does not add up to the whole.
  const others = strangers(games, kept)
  return (
    <section class="storage" aria-label="Storage">
      <div>
        <p><b>{megabytes(keptBytes ?? 0)}</b> on this device{others.length > 0 && `, with files of ${count(others.length, 'game')} this host does not have`}</p>
        <Confirm kind="quiet" ask="Clear all?" label="Clear game files" disabled={saving?.state === 'busy'}
          onConfirm={() => void lobby.clearFiles().then(() => setFailed(false), () => setFailed(true))}>Clear game files</Confirm>
      </div>
      <Shares games={games} kept={kept} />
      {failed && <p class="mistake" role="alert">The files could not be cleared. Close other GameLobby windows and try again.</p>}
    </section>
  )
}

interface Chip { key: string; label: string; without: Partial<Filters> }
/** Every question that is being asked, with a way to drop just that one. */
function active(view: Filters): Chip[] {
  const { text, seats, minutes, size, picked } = view
  const chips: (Chip | '' | 0)[] = [
    text.trim() && { key: 'text', label: `“${text.trim()}”`, without: { text: '' } },
    seats && { key: 'seats', label: seats === 1 ? '1 player' : `${seats} players`, without: { seats: 0 } },
    minutes && { key: 'minutes', label: `Up to ${minutes} min`, without: { minutes: 0 } },
    size && { key: 'size', label: `Up to ${size} MB`, without: { size: 0 } },
    ...facets.flatMap(({ id, name }) => (picked[id] ?? []).map(value => ({ key: id + value, label: name(value), without: { picked: toggled(picked, id, value) } })))
  ]
  return chips.filter(chip => !!chip)
}

function Chips({ chips, lobby }: { chips: Chip[]; lobby: Lobby }) {
  return (
    <ul class="chips" aria-label="Filters in use">
      {chips.map(({ key, label, without }) => <li key={key}><button type="button" aria-label={`Remove ${label}`} onClick={() => lobby.browse(without)}><span>{label}</span><Icon name="close" /></button></li>)}
      <li><button type="button" class="reset" aria-label="Clear all filters" onClick={() => lobby.browse(noFilters)}>Clear all</button></li>
    </ul>
  )
}

/** Says which one question stands in the way, when there is one. */
function Loosen({ games, everywhere, chips, view, lobby, tab }: { games: Game[]; everywhere: Game[]; chips: Chip[]; view: View; lobby: Lobby; tab: Tab }) {
  const ways = chips.map(chip => ({ ...chip, left: games.filter(game => matches(game, { ...view, ...chip.without })).length })).filter(({ left }) => left)
  const elsewhere = tab === 'explore' ? 0 : everywhere.filter(game => matches(game, view)).length
  return (
    <div class="row ways">
      {ways.map(({ key, label, left, without }) => <Button key={key} onClick={() => lobby.browse(without)}>Without {label}: {count(left, 'game')}</Button>)}
      {elsewhere > 0 && <Button onClick={() => lobby.browse({ tab: 'explore' })}>In Explore: {count(elsewhere, 'game')}</Button>}
      {!ways.length && !elsewhere && <Button onClick={() => lobby.browse(noFilters)}>Clear all filters</Button>}
    </div>
  )
}

/** All filters, always in view beside the list when there is room. */
function Refine({ games, view, party, lobby, open, sized }: { games: Game[]; view: View; party: number; lobby: Lobby; open: boolean; sized: string }) {
  const steps = (id: 'seats' | 'minutes' | 'size', label: string, values: number[], unit?: string) => (
    <fieldset>
      <legend>{label}</legend>
      <div class={unit ? 'steps wide' : 'steps'}>
        {[0, ...values].map(value => (
          <label key={value}>
            <input type="radio" name={`filter-${id}`} checked={view[id] === value} onChange={() => lobby.browse({ [id]: value })} />
            <span>{value ? unit ? `${value}` : value : 'Any'}{!!value && <span class="sr"> {unit ?? 'players'}</span>}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
  const box = useRef<HTMLElement>(null)
  // In a narrow window they come before the button that opens them, so the keyboard goes there.
  useLayoutEffect(() => { if (open) box.current?.focus({ preventScroll: true }) }, [open])
  const own = party > 1 && !groups.includes(party) ? [...groups, party].sort((a, b) => a - b) : groups
  return (
    <aside ref={box} class={open ? 'refine open' : 'refine'} aria-label="Filters" tabIndex={-1}>
      {steps('seats', 'Players in your group', own)}
      {steps('minutes', 'Round, up to minutes', rounds, 'minutes')}
      {steps('size', `${sized}, up to MB`, sizes, 'MB')}
      {facets.map(facet => <FacetBox key={facet.id} facet={facet} games={games} view={view} lobby={lobby} />)}
    </aside>
  )
}

function FacetBox({ facet, games, view, lobby }: { facet: typeof facets[number]; games: Game[]; view: View; lobby: Lobby }) {
  const [every, setEvery] = useState(false)
  const all = options(games, view, facet), limit = 7, drawn = facet.id === 'platform' || facet.id === 'input'
  if (all.length < 2) return null
  // What is on stays in view, also far down the list.
  const shown = every ? all : all.filter(({ on }, index) => index < limit || on)
  return (
    <fieldset>
      <legend>{facet.label}{facet.all && <small>all of these</small>}</legend>
      {shown.map(({ value, label, count, on }) => (
        <label key={value} class={count || on ? 'check' : 'check none'}>
          <input type="checkbox" checked={on} onChange={() => lobby.browse({ picked: toggled(view.picked, facet.id, value) })} />
          {drawn && <span class="mark-icons">{iconsOf(value as Platform | InputMethod).map(name => <Icon key={name} name={name} />)}</span>}
          <span class="name">{label}</span><small>{count}</small>
        </label>
      ))}
      {all.length > limit && <button type="button" class="reset" aria-expanded={every} onClick={() => setEvery(!every)}>{every ? 'Show fewer' : `Show all ${all.length}`}</button>}
    </fieldset>
  )
}
