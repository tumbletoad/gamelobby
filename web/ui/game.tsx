import type { Game } from '../../sdk/index'
import type { Room } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { downloadRange, lately, mapLength, minutesText, platformNames, roundLength, sizeText, waysToPlay, within, type Filters } from '../library'
import { megabytes, openingMap, partySize, partySizes, playedWith, players, tooSmall, type GameMap } from '../rules'
import { Confirm } from './confirm'
import { Button, pressOnce } from './controls'
import { failure, GameDownload, MapDownload } from './downloads'
import { GuideButton } from './guide'
import { Icon } from './icons'
import { isLocked } from './queue'

/** What a press on a game or map does for this player. In a party it goes to the front of the queue, or to the end when there is a queue. */
export interface Choosing { party: boolean; busy: boolean; /** The queue takes no more. */ full: boolean; choose: (game: Game, map?: GameMap) => void; add?: (game: Game, map: GameMap) => void }
type Shared = { game: Game; lobby: Lobby; state: State; /** Null on an open server, whose rotation is fixed. */ choosing: Choosing | null }

/** Whether the next launch is this one already. While a round runs it can only come again. */
export const isSelected = (room: Room | null, game: Game, map?: GameMap) => !!room && !isLocked(room) && room.gameId === game.id && room.mapId === map?.id

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' })

/** "1 to 8 players" in a column that already says players. */
const short = (sizes: string) => sizes.replace(/ players?$/, '')
/** Whether the map opens without a download. */
const isHere = ({ desktop, kept }: State, game: Game, map?: GameMap) => !!desktop || !!map && !!kept[game.id]?.maps.includes(map.id)
/** The map that the main button of this game goes to. A party that outgrew its map gets another one. */
const startOf = (game: Game, { room }: State, filters?: Filters) =>
  startMap(filters ? within(game, filters) : game, partySize(room), room?.gameId === game.id ? room.mapId : undefined)

export function Star({ game, lobby, state, words }: Omit<Shared, 'choosing'> & { words?: boolean }) {
  const on = state.profile.favorites.includes(game.id)
  return (
    <button type="button" class={`star${words ? ' button quiet' : ''}`} aria-pressed={on} aria-label={`Favorite ${game.name}`} title={on ? 'Remove from favorites' : 'Add to favorites'}
      onClick={() => lobby.favor(game.id, !on)}>
      <Icon name="star" />{words && <span>Favorite</span>}
    </button>
  )
}

const Here = ({ words }: { words: string }) => <><Icon name="check" /><span class="sr">{words}, </span></>

const Platforms = ({ game: { platforms = [] } }: { game: Game }) => platforms.length
  ? <span class="platforms" role="img" aria-label={`Runs on ${platforms.map(id => platformNames[id]).join(', ')}`} title={platforms.map(id => platformNames[id]).join(', ')}>
      {platforms.map(id => <Icon key={id} name={id} />)}
    </span>
  : <span class="platforms" />

/** One line of the list. The whole line opens it, the star beside it does not. */
export function GameRow({ game, lobby, state, choosing, open, cached, played, filters }: Shared & { open: boolean; cached: boolean; played?: number; filters?: Filters }) {
  const kept = state.kept[game.id]
  const size = cached && kept ? megabytes(kept.bytes) : sizeText(game)
  const here = isHere(state, game, startOf(game, state, filters)), ready = state.desktop ? 'Included in the app' : 'Ready to play'
  return (
    <li class={open ? 'game open' : 'game'} data-game={game.id}>
      <div class="line">
        <img src={game.image} alt="" loading="lazy" />
        <div class="title">
          <h3><button type="button" aria-expanded={open} aria-controls={`game-${game.id}`} onClick={() => lobby.browse({ open: open ? '' : game.id })}>{game.name}</button></h3>
          <p>{[game.genre, ...game.tags ?? []].map((tag, index) => <span key={tag}>{index ? `, ${tag}` : tag}</span>)}</p>
        </div>
        <Platforms game={game} />
        <span class="seats">{short(partySizes(game.maps))}<small> players</small></span>
        <span class="round">{minutesText(roundLength(game))}</span>
        <span class={here ? 'size here' : 'size'} title={here ? ready : kept ? 'Partly on this device' : 'Not on this device'}>
          {here && <Here words={ready} />}<span>{size}</span>
        </span>
        {cached && state.recording && <span class="played">{played ? lately(played) : ''}</span>}
        <Star game={game} lobby={lobby} state={state} />
        <Icon name="down" />
      </div>
      <div id={`game-${game.id}`} class="more" hidden={!open}>
        {open && <GameDetail game={game} lobby={lobby} state={state} choosing={choosing} cached={cached} filters={filters} />}
      </div>
    </li>
  )
}

/** Everything about one game, and what can be done with it. */
export function GameDetail({ game, lobby, state, choosing, titled, cached, filters }: Shared & { titled?: boolean; cached?: boolean; filters?: Filters }) {
  const { room, desktop, saving, kept } = state
  const inputs = playedWith(game), [from, to] = downloadRange(game)
  const facts: [string, string | undefined][] = [
    ['Controls', inputs && inputs[0]!.toUpperCase() + inputs.slice(1)],
    ['Round', minutesText(roundLength(game))],
    [desktop ? 'Size' : 'Download', desktop ? `Included, ${megabytes(to)}` : from === to ? megabytes(from) : `${megabytes(game.coreBytes)} once, then ${game.maps.length > 1 ? 'each map' : 'the map'}`],
    ['Runs on', game.platforms?.map(id => platformNames[id]).join(', ')],
    ['Made by', game.developer],
    ['Released', game.released && date.format(new Date(game.released))],
    ['Version', game.version]
  ]
  const party = partySize(room)
  const start = startOf(game, state, filters), stays = isSelected(room, game, start)
  const queued: Record<string, number> = {}, blocked = !!choosing && (choosing.busy || choosing.full)
  for (const { gameId, mapId } of choosing && room?.queue.slice(1) || []) if (gameId === game.id) queued[mapId] = (queued[mapId] ?? 0) + 1
  const inQueue = game.maps.filter(({ id }) => queued[id])
  const fitting = filters ? within(game, filters).maps : game.maps
  return (
    <div class="opened">
      <div class="about">
        {titled && <h3>{game.name}</h3>}
        <p>{game.description}</p>
        <dl>{facts.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        <div class="row">
          {choosing && <Button kind="primary" disabled={blocked && !stays} onClick={() => choosing.choose(game, start)}>{!choosing.party ? 'Create party' : stays ? 'Back to your party' : 'Play next'}</Button>}
          {choosing?.add && start && <Button icon="plus" disabled={blocked} onClick={() => choosing.add!(game, start)}>Add to queue</Button>}
          {!desktop && (cached ? <Remove game={game} lobby={lobby} saving={saving} /> : <GameDownload game={game} lobby={lobby} state={state} />)}
          {state.servers && <Button icon="servers" onClick={() => lobby.showServers(game.id)}>Find servers</Button>}
          <GuideButton game={game} lobby={lobby} state={state} />
          <Star game={game} lobby={lobby} state={state} words />
        </div>
        {/* A press on a button above changes no more than this line, so it is said aloud. */}
        <p class="note" role="status">{[!choosing && 'Leave the server to play something else.', choosing?.full && 'The queue is full.', choosing && !stays && !choosing.full && start && game.maps.length > 1 && `${room ? 'Plays' : 'Starts'} on ${start.name}.`,
          inQueue.length > 0 && (game.maps.length > 1 ? `In the queue: ${inQueue.map(({ id, name }) => name + (queued[id]! > 1 ? ` ${queued[id]} times` : '')).join(', ')}.` : `${inTheQueue(queued[inQueue[0]!.id]!)}.`)].filter(Boolean).join(' ')}</p>
      </div>
      <ul class="maps" aria-label={`Maps in ${game.name}`}>
        {game.maps.map(map => {
          const chosen = isSelected(room, game, map)
          const small = map.maxPlayers < party
          const here = isHere(state, game, map), part = cached && !here && kept[game.id]?.mapBytes[map.id], coming = saving?.state === 'busy' && saving.gameId === game.id && saving.mapId === map.id
          const fits = fitting.includes(map)
          const ways = waysToPlay(map).map(({ name }) => name), about = `about-${game.id}-${map.id}`
          return (
            <li key={map.id} class={fits ? 'map' : 'map aside'}>
              <img src={map.image} alt="" loading="lazy" />
              <div>
                <b>{map.name}</b>
                <small id={about}>{[players(map), ...ways, minutesText(mapLength(game, map))].filter(Boolean).join(', ')}{!fits && <> <em>Outside your filters</em></>}{small && <> <em class="mistake">{tooSmall}</em></>}{queued[map.id] && <> <em class="queued">{inTheQueue(queued[map.id]!)}</em></>}</small>
                {saving?.state === 'failed' && saving.gameId === game.id && saving.mapId === map.id && <small class="mistake" role="alert">{failure(saving)}</small>}
              </div>
              <span class={here ? 'size here' : 'size'}>{here && <Here words="On this device" />}<span>{coming ? `${Math.round(saving.progress * 100)}%` : part ? `Part of ${megabytes(map.bytes)}` : megabytes(map.bytes)}</span></span>
              <span class="files">{!desktop && <>
                {!here && <MapDownload game={game} map={map} lobby={lobby} saving={saving} />}
                {cached && (here || part) && <Remove game={game} map={map} lobby={lobby} saving={saving} />}
              </>}
                {choosing?.add && <button type="button" class="star" disabled={blocked} aria-label={`Add ${map.name} to the queue`} title="Add to queue" {...pressOnce} onClick={() => choosing.add!(game, map)}><Icon name="plus" /></button>}</span>
              {choosing && <Button disabled={blocked && !chosen} label={chosen ? `Chosen: ${map.name}` : choosing.party ? `Play ${map.name} next` : `Create a party on ${map.name}`} describedBy={about} onClick={() => choosing.choose(game, map)}>
                {chosen ? 'Chosen' : choosing.party ? 'Play next' : 'Create party'}</Button>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const inTheQueue = (times: number) => times > 1 ? `${times} times in the queue` : 'In the queue'

/** Gives the space back. The files come again with the next round or download. */
function Remove({ game, map, lobby, saving }: { game: Game; map?: GameMap; lobby: Lobby; saving: State['saving'] }) {
  return <Confirm kind="quiet" ask="Remove?" label={`Remove ${map?.name ?? game.name}`} disabled={saving?.state === 'busy' && saving.gameId === game.id}
    onConfirm={() => void lobby.removeFiles(game.id, map?.id)}>{map ? 'Remove' : 'Remove game'}</Confirm>
}

/** A picture with a name, for the shelves on the first tab. */
export function GameTile({ game, open, note, lobby, state, onToggle }: Omit<Shared, 'choosing'> & { open: boolean; note?: string; onToggle: () => void }) {
  return (
    <li class={open ? 'tile open' : 'tile'} data-game={game.id}>
      <img src={game.image} alt="" loading="lazy" />
      <div>
        <h3><button type="button" aria-expanded={open} onClick={onToggle}>{game.name}</button></h3>
        <p>{note ?? <><span>{partySizes(game.maps)},</span> <span>{sizeText(game)}</span></>}</p>
      </div>
      <Star game={game} lobby={lobby} state={state} />
    </li>
  )
}

/** Where someone who plays this game should start. */
export const startMap = (game: Game, party: number, current?: string) => party ? openingMap(game, party, current) : game.maps[0]
