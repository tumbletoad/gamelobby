import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { RefObject } from 'preact'
import type { Game } from '../../sdk/index'
import { queueLimit, validName } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { arrange, facets, fitsGroup, lately, matches, noFilters, options, shelved, sorts, toggled, type Filters, type Kept, type Shelf, type SortId, type Tab, type View } from '../library'
import { megabytes, partySize } from '../rules'
import { Confirm } from './confirm'
import { Button, Notice } from './controls'
import { GameDetail, GameRow, GameTile, isSelected, type Choosing } from './game'
import { Icon } from './icons'
import { isLocked } from './queue'
import { NameQuestion } from './start'

const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`
const groups = [1, 2, 3, 4, 5, 6, 8, 12, 16], rounds = [5, 10, 20, 45], sizes = [25, 50, 100]

export function Games({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, profile, problem, link, room, view, kept, desktop } = state
  const [asking, setAsking] = useState<(() => void) | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const shelf: Shelf = { favorites: profile.favorites, kept, played: lastPlayed(state) }
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'home', label: 'Home' },
    { id: 'favorites', label: 'Favorites', count: shelved(games, 'favorites', shelf).length },
    // The app holds every game from the start, so there is nothing to keep apart.
    ...desktop ? [] : [{ id: 'cached' as const, label: 'Cached', count: state.keptBytes === null ? undefined : shelved(games, 'cached', shelf).length }],
    { id: 'explore', label: 'Explore', count: games.length }
  ]
  const choosing: Choosing | null = room?.publicServer ? null : {
    party: !!room, busy: link === 'connecting' || link === 'reconnecting', full: !!room && room.queue.length >= queueLimit,
    choose(game, map) {
      if (!map) return
      if (room) {
        if (!isSelected(room, game, map)) lobby.send({ type: 'queue-add', gameId: game.id, mapId: map.id, position: 'front' })
        // What starts now is in the party. What waits behind a round is no reason to leave this page.
        return isLocked(room) ? undefined : lobby.show('party')
      }
      const create = () => lobby.create(game.id, map.id)
      if (validName(profile.name.trim())) create()
      else setAsking(() => create)
    },
    ...room?.queue.length && { add: (game, map) => lobby.send({ type: 'queue-add', gameId: game.id, mapId: map.id, position: 'end' }) }
  }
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
  const type = (text: string) => lobby.browse({ text, ...view.tab === 'home' && text.trim() && { tab: 'explore', open: null } })
  const shared = { lobby, state, choosing, shelf }
  const page = useRef<HTMLDivElement>(null)
  useFocusStays(page)
  return (
    <div class="scroll"><div class="page library" ref={page}>
      <header class="browse">
        <h1 tabIndex={-1}>Games</h1>
        <nav class="tabs" aria-label="Games">
          {tabs.map(({ id, label, count }) => (
            <button key={id} type="button" aria-current={view.tab === id ? 'true' : undefined} onClick={() => lobby.browse({ tab: id, open: null, ...id === 'home' && { text: '' } })}>
              {label}{count !== undefined && <span>{count}</span>}
            </button>
          ))}
        </nav>
        <label class="search"><Icon name="search" /><input ref={search} class="field" type="search" aria-label="Search games" placeholder="Search games, maps and tags" autocomplete="off" spellcheck={false}
          value={view.text} onInput={event => type(event.currentTarget.value)} /></label>
      </header>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      {state.fleeting && !desktop && <Notice mistake={false} text="This browser may keep downloads only until you close this window." />}
      {!games.length ? <p class="lead">This host has no games installed.</p>
        : view.tab === 'home' ? <Home {...shared} /> : <List {...shared} tab={view.tab} />}
    </div>
    {asking && <NameQuestion lobby={lobby} action="Create party" onDone={asking} onClose={() => setAsking(null)} />}
    </div>
  )
}

/** A press can remove its own button, or the whole game around it. Whoever was on it goes on beside it, or on the game that takes its place. */
function useFocusStays(page: RefObject<HTMLDivElement | null>) {
  const from = page.current?.contains(document.activeElement) ? document.activeElement : null
  const game = from?.closest('[data-game]')
  const places = [from?.closest('.map'), from?.closest('.opened'), game, game?.nextElementSibling, game?.previousElementSibling]
  useLayoutEffect(() => {
    if (!from || document.activeElement !== document.body) return
    const button = places.map(place => place?.isConnected && place.querySelector<HTMLElement>('h3 button, button:not(:disabled)')).find(Boolean)
      || page.current?.querySelector<HTMLElement>('.empty button') || page.current?.querySelector<HTMLElement>('.tabs [aria-current]')
    button && button.focus({ preventScroll: true })
  })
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

/** More says where the button leads when that is another list than this shelf. */
interface Row { id: string; title: string; games: Game[]; more?: string; tab?: Tab; note?: (game: Game) => string; find?: Partial<View> }

/** A little of every tab. Each game stands on the first shelf it belongs to, so the ones below show something else. */
function Home({ lobby, state, choosing, shelf }: Parts) {
  const { catalog: { games }, profile, room, view, desktop } = state
  // A star pressed here counts at once, but moves nothing on this page until the next visit.
  const [favorites] = useState(profile.favorites)
  const party = partySize(room)
  const by = (sort: SortId, from = games) => arrange(from, { sort, down: sorts[sort].down }, shelf)
  const rows: (Row | false)[] = [
    { id: 'again', title: 'Play again', more: 'Explore by last played', games: by('played').filter(({ id }) => shelf.played[id]), note: game => `Played ${lately(shelf.played[game.id]!)}`, find: { sort: 'played', down: true } },
    { id: 'favorites', title: 'Favorites', more: 'All favorites', games: shelved(games, 'favorites', { ...shelf, favorites }).sort((a, b) => favorites.indexOf(b.id) - favorites.indexOf(a.id)), tab: 'favorites' },
    party > 1 && { id: 'fits', title: `Fits your party of ${party}`, games: by('released').filter(game => fitsGroup(game, party)), find: { seats: party } },
    { id: 'new', title: 'New', more: 'Explore by newest', games: by('released').filter(game => game.released), find: { sort: 'released', down: true } },
    { id: 'more', title: 'More games', games },
    !desktop && { id: 'here', title: 'On this device', games: by('played', shelved(games, 'cached', shelf)), tab: 'cached', note: game => `${megabytes(shelf.kept[game.id]!.bytes)}, ${keptText(game, shelf.kept[game.id]!)}` }
  ]
  if (games.length <= 6) return <List lobby={lobby} state={state} choosing={choosing} shelf={shelf} tab="explore" bare />
  const [at, name] = (view.open ?? '').split('/')
  const above = new Set<Game>()
  return (
    <>
      {rows.map(row => {
        if (!row) return
        const { id, title, games: all, more = `Show all ${all.length}`, tab = 'explore', note, find } = row
        const shown = all.filter(game => !above.has(game)).slice(0, 8), open = at === id ? shown.find(({ id }) => id === name) : undefined
        if (!shown.length) return
        for (const game of shown) above.add(game)
        return (
          <section key={id} class="shelf" aria-labelledby={`shelf-${id}`}>
            <header>
              <h2 id={`shelf-${id}`}>{title}</h2>
              <button type="button" class="reset" aria-label={`${more}: ${title}`} onClick={() => lobby.browse({ ...noFilters, tab, open: null, ...find })}>{more}</button>
            </header>
            <ul class="tiles">{shown.map(game => <GameTile key={game.id} game={game} lobby={lobby} state={state} open={open === game} note={note?.(game)}
              onToggle={() => lobby.browse({ open: open === game ? '' : `${id}/${game.id}` })} />)}</ul>
            {open && <GameDetail game={open} lobby={lobby} state={state} choosing={choosing} titled />}
          </section>
        )
      })}
    </>
  )
}

/** How much of a game is here. */
function keptText({ maps }: Game, kept: Kept): string {
  const here = maps.filter(({ id }) => kept.maps.includes(id)).length
  return !here ? 'not complete' : here === maps.length ? 'ready to play' : `${here} of ${maps.length} maps`
}

function List({ lobby, state, choosing, shelf, tab, bare }: Parts & { tab: Tab; bare?: boolean }) {
  const { catalog: { games }, view, room, recording, desktop } = state
  const [filtering, setFiltering] = useState(false)
  const all = shelved(games, tab, shelf)
  // A list without heads to sort by keeps the order the host chose.
  const found = bare ? all : arrange(all.filter(game => matches(game, view)), view, shelf, tab === 'cached')
  const cached = tab === 'cached'
  const open = view.open ?? (games.length === 1 ? games[0]!.id : '')
  const nameOf = (sort: SortId) => (cached || desktop) && sort === 'size' ? 'Size' : sorts[sort].label
  const sortBy = (sort: SortId) => lobby.browse(view.sort === sort ? { down: !view.down } : { sort, down: sorts[sort].down })
  const head = (sort: SortId) => (
    <button type="button" class={sort} aria-pressed={view.sort === sort} title={`Sort by ${nameOf(sort).toLowerCase()}`} onClick={() => sortBy(sort)}>
      {nameOf(sort)}{view.sort === sort && <><span class="sr">, {view.down ? 'descending' : 'ascending'}</span><i class={view.down ? 'down' : 'up'}><Icon name="down" /></i></>}
    </button>
  )
  // One game needs no filters. The tabs of a larger library all look the same.
  const few = bare || games.length < 2
  const chips = bare ? [] : active(view)
  const line = useRef<HTMLUListElement>(null)
  // A game that opens low in the window comes up, so its maps are there too.
  useLayoutEffect(() => {
    const more = view.open && line.current?.querySelector(`[data-game="${CSS.escape(view.open)}"]`)
    if (more) more.scrollIntoView({ block: 'nearest' })
  }, [view.open])

  // The first look takes a moment, and until then nobody knows.
  if (!all.length && cached && state.keptBytes === null) return null
  if (!all.length) return (
    <>
      {cached && !!state.keptBytes && <Storage games={all} lobby={lobby} state={state} />}
      <div class="empty">
        <Icon name={cached ? 'download' : 'star'} />
        <h2>{!cached ? 'No favorites yet' : state.keptBytes ? 'No game from this host on this device yet' : 'Nothing on this device yet'}</h2>
        <p>{cached ? 'A game you play or download stays here, so it opens faster next time.' : 'Press the star beside a game and it stays here.'}</p>
        <Button onClick={() => lobby.browse({ tab: 'explore', open: null })}>Explore games</Button>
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
            {/* Not every order has a head to press, and a small window has none. */}
            <button type="button" class="button quiet turn" aria-label={view.down ? 'Descending' : 'Ascending'} title={view.down ? 'Descending' : 'Ascending'} onClick={() => lobby.browse({ down: !view.down })}>
              <i class={view.down ? 'down' : 'up'}><Icon name="down" /></i>
            </button>
          </div>
        )}
        {chips.length > 0 && <Chips chips={chips} lobby={lobby} />}
        {found.length ? (
          <div class={`list${cached ? ' cached' : ''}${cached && recording ? ' dated' : ''}`}>
            {!few && <div class="heads" role="group" aria-label="Sort by">
              {head('name')}<span class="platforms">Runs on</span>{head('players')}{head('round')}{head('size')}{cached && recording && head('played')}
            </div>}
            <ul ref={line}>{found.map(game => <GameRow key={game.id} game={game} lobby={lobby} state={state} choosing={choosing} cached={cached} open={open === game.id} filters={bare ? undefined : view} played={shelf.played[game.id]} />)}</ul>
          </div>
        ) : (
          <div class="empty">
            <Icon name="search" />
            <h2>No game fits all of this</h2>
            <Loosen games={all} everywhere={games} chips={chips} view={view} lobby={lobby} tab={tab} />
          </div>
        )}
      </div>
    </div>
  )
}

/** How much room the games take here, which ones take it, and a way to get all of it back. */
function Storage({ games, lobby, state: { kept, keptBytes, saving } }: { games: Game[]; lobby: Lobby; state: State }) {
  const [failed, setFailed] = useState(false)
  const largest = games.map(game => ({ game, bytes: kept[game.id]!.bytes })).sort((a, b) => b.bytes - a.bytes)
  // Games can share files, so what each of them holds does not add up to the whole.
  const others = Object.keys(kept).filter(id => !games.some(game => game.id === id))
  return (
    <section class="storage" aria-label="Storage">
      <div>
        <p><b>{megabytes(keptBytes ?? 0)}</b> on this device{others.length > 0 && `, with files of ${count(others.length, 'game')} this host does not have`}</p>
        <Confirm kind="quiet" ask="Clear all?" label="Clear game files" disabled={saving?.state === 'busy'}
          onConfirm={() => void lobby.clearFiles().then(() => setFailed(false), () => setFailed(true))}>Clear all</Confirm>
      </div>
      {/* The list below says the same in words. */}
      <ol aria-hidden="true">{largest.map(({ game, bytes }) => <li key={game.id} style={{ flexGrow: bytes }} title={`${game.name}, ${megabytes(bytes)}`}><span>{game.name}</span></li>)}
        {others.length > 0 && <li style={{ flexGrow: others.reduce((sum, id) => sum + kept[id]!.bytes, 0) }}><span>Other games</span></li>}</ol>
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
      <li><button type="button" class="reset" onClick={() => lobby.browse(noFilters)}>Clear filters</button></li>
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
  const all = options(games, view, facet), limit = 7
  if (all.length < 2) return null
  // What is on stays in view, also far down the list.
  const shown = every ? all : all.filter(({ on }, index) => index < limit || on)
  return (
    <fieldset>
      <legend>{facet.label}{facet.all && <small>all of these</small>}</legend>
      {shown.map(({ value, label, count, on }) => (
        <label key={value} class={count || on ? 'check' : 'check none'}>
          <input type="checkbox" checked={on} onChange={() => lobby.browse({ picked: toggled(view.picked, facet.id, value) })} />
          <span>{label}</span><small>{count}</small>
        </label>
      ))}
      {all.length > limit && <button type="button" class="reset" aria-expanded={every} onClick={() => setEvery(!every)}>{every ? 'Show fewer' : `Show all ${all.length}`}</button>}
    </fieldset>
  )
}
