import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import { queueLimit, validName } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { downloadRange, mapLength, minutesText, roundLength, sizeText, waysToPlay } from '../library'
import { megabytes, partySize, partySizes, players, tooSmall } from '../rules'
import { focusControls } from './bindings'
import { Button, pressOnce } from './controls'
import { failure, GameDownload, MapDownload, Remove } from './downloads'
import { isHere, isSelected, Star, startIn, type Choosing } from './game'
import { GuideButton } from './guide'
import { Icon } from './icons'
import { Keys } from './keys'
import { Controls, Platforms } from './marks'
import { PlaceButtons } from './placement'
import { isLocked } from './queue'
import { focusServers } from './servers'
import { NameQuestion } from './start'

/** What a press on a game or map does, and the question for a name that can come first. That stands once on the page. On an open server nobody chooses, because its rotation is fixed. */
export function useChoosing(lobby: Lobby, { link, room, profile }: State, onLeave?: () => void): [Choosing | null, ComponentChildren] {
  const [asking, setAsking] = useState<(() => void) | null>(null)
  if (room?.publicServer) return [null, null]
  return [{
    party: !!room, busy: link === 'connecting' || link === 'reconnecting', full: !!room && room.queue.length >= queueLimit,
    choose(game, map) {
      if (!map) return
      if (room) {
        if (!isSelected(room, game, map)) lobby.send({ type: 'queue-add', gameId: game.id, mapId: map.id, position: 'front' })
        // What starts now is in the party. What waits behind a round is no reason to leave this page.
        if (isLocked(room)) return
        onLeave?.()
        return lobby.show('party')
      }
      const create = () => lobby.create(game.id, map.id)
      if (validName(profile.name.trim())) create()
      else setAsking(() => create)
    },
    ...room?.queue.length && { add: (game, map) => lobby.send({ type: 'queue-add', gameId: game.id, mapId: map.id, position: 'end' }) }
  }, asking && <NameQuestion lobby={lobby} action="Create party" onDone={asking} onClose={() => setAsking(null)} />]
}

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' })
const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`
const inTheQueue = (times: number) => times > 1 ? `${times} times in the queue` : 'In the queue'
/** As many as say how a game plays, before its tools and its boards. */
const mainKeys = 12

/** Everything about one game, and what can be done with it. Its own width decides the layout, so it stands in a tab or on a page.
 *  On a page its name opens it as a tab, in any of the three places. `onLeave` hears that it makes way for the party, for Settings or for the open servers. */
export function GameDetail({ game, lobby, state, map: found, inTab, onLeave }: { game: Game; lobby: Lobby; state: State; /** The one it was found by. */ map?: string; inTab?: boolean; onLeave?: () => void }) {
  const { room, desktop, saving, kept } = state
  const [choosing, question] = useChoosing(lobby, state, onLeave)
  const held = kept[game.id], whole = !!held && game.maps.every(({ id }) => held.maps.includes(id)), here = held?.maps.length ?? 0
  const keys = game.localSettings.filter(field => field.kind === 'key').slice(0, mainKeys)
  const facts: [string, ComponentChildren][] = [
    ['Players', partySizes(game.maps).replace(/ players?$/, '')],
    ['Round', minutesText(roundLength(game))],
    desktop ? ['Size', `Included, ${megabytes(downloadRange(game)[1])}`]
      : held ? ['On this device', `${megabytes(held.bytes)}${whole ? '' : here ? `, ${here} of ${count(game.maps.length, 'map')}` : ', not complete'}`] : ['Download', sizeText(game)],
    ['Controls', game.inputs?.length && <Controls game={game} words />],
    ['Runs on', game.platforms?.length && <Platforms game={game} words />],
    ['Tags', game.tags?.join(', ')],
    ['Released', game.released && date.format(new Date(game.released))],
    ['Version', game.version]
  ]
  const party = partySize(room)
  const start = startIn(game, state, found), stays = isSelected(room, game, start)
  const queued: Record<string, number> = {}, blocked = !!choosing && (choosing.busy || choosing.full)
  for (const { gameId, mapId } of choosing && room?.queue.slice(1) || []) if (gameId === game.id) queued[mapId] = (queued[mapId] ?? 0) + 1
  const inQueue = game.maps.filter(({ id }) => queued[id])
  const open = () => lobby.openDocument({ kind: 'game', id: game.id })
  // A download that ends, or files that go, take their button along. Whoever was on it goes on with the same map, or with the game.
  const root = useRef<HTMLDivElement>(null), from = root.current?.contains(document.activeElement) ? document.activeElement : null
  const places = [from?.closest('.map footer'), from?.closest('.game-page')?.querySelector('.actions')]
  useLayoutEffect(() => {
    if (!from || document.activeElement !== document.body) return
    places.map(place => place && [...place.querySelectorAll<HTMLElement>('.button:not(:disabled)')].at(place.matches('footer') ? -1 : 0)).find(Boolean)?.focus({ preventScroll: true })
  })
  return (
    <div class="game-room" ref={root} data-game={inTab ? undefined : game.id}>
      <article class="game-page" aria-label={game.name}>
        <img class="art" src={game.image} alt="" />
        <div class="about">
          <header>
            <h2>{inTab ? game.name : <button type="button" onClick={open}>{game.name}</button>}</h2>
            <p>{game.genre}{game.developer && ` by ${game.developer}`}</p>
          </header>
          <p class="pitch">{game.description}</p>
          <div class="actions">
            {choosing && <Button kind="primary" icon="play" disabled={blocked && !stays} onClick={() => choosing.choose(game, start)}>{!choosing.party ? 'Create party' : stays ? 'Back to your party' : 'Play next'}</Button>}
            {choosing?.add && start && <Button icon="plus" disabled={blocked} onClick={() => choosing.add!(game, start)}>Add to queue</Button>}
            <GuideButton kind="plain" game={game} lobby={lobby} state={state} />
            {state.servers && <Button icon="servers" onClick={() => { onLeave?.(); lobby.showServers(game.id, inTab); focusServers() }}>Find open servers</Button>}
            <Star game={game} lobby={lobby} state={state} words />
            {!desktop && <GameDownload game={game} lobby={lobby} state={state} />}
            {!desktop && held && <Remove game={game} lobby={lobby} saving={saving}>Remove game</Remove>}
          </div>
          {/* A press on a button above changes no more than this line, so it is said aloud. */}
          <p class="note" role="status">{[!choosing && 'Leave the server to play something else.', choosing?.full && 'The queue is full.', choosing && !stays && !choosing.full && start && game.maps.length > 1 && `${room ? 'Plays' : 'Starts'} on ${start.name}.`,
            inQueue.length > 0 && (game.maps.length > 1 ? `In the queue: ${inQueue.map(({ id, name }) => name + (queued[id]! > 1 ? ` ${queued[id]} times` : '')).join(', ')}.` : `${inTheQueue(queued[inQueue[0]!.id]!)}.`)].filter(Boolean).join(' ')}</p>
          <dl>{facts.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          {!inTab && <div class="views"><span>Open in its own view</span><PlaceButtons onChoose={place => { lobby.placeDocuments({ place }); open() }} /></div>}
        </div>
        <section class="maps-of">
          <h3>{count(game.maps.length, 'map')}</h3>
          <ul class="maps" style={{ '--maps': game.maps.length }} aria-label={`Maps in ${game.name}`}>
            {game.maps.map(map => {
              const chosen = isSelected(room, game, map), ready = isHere(state, game, map)
              const part = !ready && held?.mapBytes[map.id], own = saving?.gameId === game.id && saving.mapId === map.id ? saving : undefined
              const about = `about-${game.id}-${map.id}`
              const size = own?.state === 'busy' ? `${Math.round(own.progress * 100)}%` : part ? `Part of ${megabytes(map.bytes)}` : megabytes(map.bytes)
              return (
                <li key={map.id} class="map">
                  <img src={map.image} alt="" loading="lazy" />
                  <div>
                    <h4>{map.name}</h4>
                    <p class="small" id={about}>{[players(map), ...new Set(waysToPlay(map).map(({ name }) => name)), minutesText(mapLength(game, map))].filter(Boolean).join(', ')}{map.maxPlayers < party && <> <em class="mistake">{tooSmall}</em></>}{queued[map.id] && <> <em class="queued">{inTheQueue(queued[map.id]!)}</em></>}</p>
                    {map.description && map.description !== game.description && <p>{map.description}</p>}
                    {own?.state === 'failed' && <p class="small mistake" role="alert">{failure(own)}</p>}
                    <footer>
                      <span class={ready ? 'size here' : 'size'} title={ready ? desktop ? 'Included in the app' : 'On this device' : undefined}>{ready && <><Icon name="check" /><span class="sr">On this device, </span></>}<span>{size}</span></span>
                      {!desktop && !ready && <MapDownload game={game} map={map} lobby={lobby} saving={saving} />}
                      {!desktop && (ready || part) && <Remove game={game} map={map} lobby={lobby} saving={saving}>Remove</Remove>}
                      {choosing?.add && <button type="button" class="star" disabled={blocked} aria-label={`Add ${map.name} to the queue`} title="Add to queue" {...pressOnce} onClick={() => choosing.add!(game, map)}><Icon name="plus" /></button>}
                      {choosing && <Button icon={chosen ? 'check' : 'play'} disabled={blocked && !chosen} label={chosen ? `Chosen: ${map.name}` : choosing.party ? `Play ${map.name} next` : `Play ${map.name}`} hint={choosing.party ? undefined : `Create a party on ${map.name}`} describedBy={about} onClick={() => choosing.choose(game, map)}>
                        {chosen ? 'Chosen' : choosing.party ? 'Play next' : 'Play'}</Button>}
                    </footer>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
        {keys.length > 0 && <section class="keys-of">
          <header><h3>Controls</h3><Button kind="quiet" icon="keyboard" label={`Change controls of ${game.name}`} onClick={() => { onLeave?.(); lobby.tuneGame(game.id, inTab); focusControls() }}>Change controls</Button></header>
          <Keys fields={keys} values={lobby.localSettings(game.id)} />
        </section>}
      </article>
      {question}
    </div>
  )
}
