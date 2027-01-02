import type { ComponentChildren } from 'preact'
import type { Game } from '../../sdk/index'
import type { Lobby, State } from '../lobby'
import { downloadRange, minutesText, roundLength, sizeText, type Filters } from '../library'
import { megabytes, partySize, partySizes, tooSmall } from '../rules'
import { pressOnce } from './controls'
import { failure } from './downloads'
import { docOf, isHere, isOpen, isSelected, Star, startOf, type Choosing } from './game'
import { Icon, type IconName } from './icons'
import { Controls, Platforms } from './marks'

/** "2–8" where a drawing says what it is. Who listens hears the whole words. */
const short = (text: string) => text.replaceAll(' to ', '–')

function Fact({ icon, name, words, warn, children }: { icon: IconName; name: string; words: string; warn?: boolean; children: ComponentChildren }) {
  return <span class={`fact ${name}${warn ? ' mistake' : ''}`} title={words}><Icon name={icon} /><span aria-hidden="true">{children}</span><span class="sr">{words}</span></span>
}

/** Whether a game opens at once, what it takes here, or how much has to come first. */
function Size({ game, state: { desktop, kept, saving }, here }: { game: Game; state: State; here: boolean }) {
  const held = kept[game.id], [, all] = downloadRange(game)
  if (saving?.state === 'busy' && saving.gameId === game.id) {
    const percent = `${Math.round(saving.progress * 100)}%`
    return <Fact icon="download" name="size" words={`Downloading, ${percent}`}>Downloading, {percent}</Fact>
  }
  if (desktop) return <Fact icon="check" name="size here" words={`Included in the app, ${megabytes(all)}`}>Included, {megabytes(all)}</Fact>
  if (!held) return <Fact icon="download" name="size" words={`Not on this device, ${sizeText(game)} to download`}>{short(sizeText(game))}</Fact>
  const maps = game.maps.filter(({ id }) => held.maps.includes(id)).length
  const part = !maps ? 'Not complete' : maps < game.maps.length ? `${maps} of ${game.maps.length} maps` : 'Installed'
  return <Fact icon={here ? 'check' : 'download'} name={here ? 'size here' : 'size'} words={`${here ? 'Ready to play' : 'Partly on this device'}, ${maps ? part + ', ' : ''}${megabytes(held.bytes)}`}>{part}, {megabytes(held.bytes)}</Fact>
}

/** The line of the keyboard goes around the whole card, so all of it comes into view, and its name where a card is higher than the page. */
export const wholeCard = (title: HTMLElement) => { for (const part of [title.closest('.game') ?? title, title]) part.scrollIntoView({ block: 'nearest' }) }

/** One game in a grid. A press anywhere on it opens the game, apart from the star and the button to play. */
export function GameCard({ game, lobby, state, choosing, filters, note, lead }: {
  game: Game; lobby: Lobby; state: State; /** Null where nobody chooses, as on an open server. */ choosing: Choosing | null; filters?: Filters
  /** What this list is about, such as when the game was played. */
  note?: string
  /** The large card at the start of a section, and how many columns it takes. */
  lead?: number
}) {
  const { room, saving } = state
  const open = isOpen(state, game)
  const start = startOf(game, state, filters), chosen = isSelected(room, game, start)
  const failed = saving?.state === 'failed' && saving.gameId === game.id
  const queued = choosing && room ? room.queue.slice(1).filter(({ gameId }) => gameId === game.id).length : 0
  const party = partySize(room), small = game.maps.every(map => map.maxPlayers < party)
  const mine = !!room && room.gameId === game.id
  const says = mine ? room.publicServer ? 'on this server' : 'in your party' : queued ? 'in the queue' : start && start !== startOf(game, state) ? `starts on ${start.name}` : note
  const play = !choosing?.party ? `Create a party with ${game.name}` : chosen ? `Back to your party with ${game.name}` : `Play ${game.name} next`
  const words = !choosing?.party ? 'Create party' : chosen ? 'Back to your party' : 'Play next'
  return (
    <li class={`game${open ? ' open' : ''}${mine ? ' chosen' : ''}${lead ? ' large' : ''}`} style={lead ? { '--span': lead } : undefined} data-game={game.id}>
      <div class="face">
        <img src={game.image} alt="" loading="lazy" decoding="async" />
        {/* A fact tells more about itself under the mouse, so it lies in front of the name. A press on it opens the game all the same. */}
        <div class="words" onClick={() => lobby.openDocument(docOf(game, state, filters))}>
          <h3 title={game.name}><button type="button" aria-current={open ? 'true' : undefined}
            // Only on the way through the page. Whoever comes back from a window finds the page where it was.
            onKeyUp={event => event.key === 'Tab' && wholeCard(event.currentTarget)}>{game.name}</button></h3>
          {failed ? <p class="kind mistake" role={open ? undefined : 'alert'} title={failure(saving)}><span>{failure(saving)}</span></p>
            : <p class={says ? 'kind told' : 'kind'}><span>{game.genre}</span>{says ? <span class={mine || queued ? 'now' : undefined}>, {says}</span> : game.tags?.map(tag => <span key={tag}>, {tag}</span>)}</p>}
          <p class="idea">{game.description}</p>
          <div class="facts-of">
            <Fact icon={small ? 'warning' : 'people'} name="seats" warn={small} words={partySizes(game.maps) + (small ? `. ${tooSmall}` : '')}>{short(partySizes(game.maps).replace(/ players?$/, ''))}</Fact>
            {roundLength(game) && <Fact icon="history" name="round" words={`A round of ${minutesText(roundLength(game))}`}>{short(minutesText(roundLength(game)))}</Fact>}
            <Size game={game} state={state} here={isHere(state, game, start)} />
          </div>
          <div class="played-on"><Platforms game={game} /><Controls game={game} /></div>
        </div>
        <Star game={game} lobby={lobby} state={state} />
        {choosing && <button type="button" class={`button play${lead ? ' primary' : ''}`} aria-label={play} title={words} disabled={(choosing.busy || choosing.full) && !chosen} {...pressOnce} onClick={() => choosing.choose(game, start)}>
          <Icon name="play" />{!!lead && <span>{words}</span>}
        </button>}
      </div>
      {saving?.state === 'busy' && saving.gameId === game.id && <progress value={saving.progress} aria-label={`Downloading ${game.name}`} />}
    </li>
  )
}
