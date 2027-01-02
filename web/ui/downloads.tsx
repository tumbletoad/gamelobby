import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import { choice, upcoming, type Lobby, type State } from '../lobby'
import { downloadRange, type Kept } from '../library'
import { packageStorage } from '../packages'
import { aheadRates } from '../profile'
import { findMap, megabytes, type GameMap } from '../rules'
import { Confirm } from './confirm'
import { Button } from './controls'
import { Icon } from './icons'

/** Looks at the stored files now, after every change and when the player returns. Null until the first answer about this choice. */
function useStored(lobby: Lobby, files: number, gameId = '', mapId = '') {
  const chosen = mapId && choice(gameId, mapId)
  const [held, setHeld] = useState<Awaited<ReturnType<typeof packageStorage>> & { chosen: string } | null>(null)
  const latest = useRef(0)
  useEffect(() => {
    async function measure() {
      const turn = ++latest.current
      const found = await packageStorage(mapId ? { gameId, mapId } : undefined)
      // A slow answer must not replace a newer one.
      if (turn !== latest.current) return
      setHeld({ ...found, chosen })
      lobby.found(files, found.cores, chosen, found.remaining)
    }
    void measure()
    // Another window can also change the files by playing.
    window.addEventListener('focus', measure)
    return () => {
      latest.current++
      window.removeEventListener('focus', measure)
    }
  }, [files, chosen])
  return held?.chosen === chosen ? held : null
}

/** The same limit in Settings and beside the game that uses the connection. */
export function NextDownload({ lobby, state: { catalog, profile, ahead, room, kept, selfId } }: { lobby: Lobby; state: State }) {
  const next = room?.phase === 'playing' && upcoming(room, selfId)
  const map = next && findMap(catalog, next)
  let about = profile.ahead ? 'If ping rises sharply, the download pauses until the round ends.'
    : 'The next map waits for you to download it or for its round to start.'
  if (next && map) {
    if (ahead?.gameId === next.gameId && ahead.mapId === next.mapId) about = `Downloading ${map.name} · ${Math.floor(ahead.progress * 100)}%`
    else if (kept[next.gameId]?.maps.includes(next.mapId)) about = `${map.name} is ready.`
    else if (profile.ahead && lobby.preloadPaused) about = `${map.name} paused until the round ends to protect your connection.`
  }
  return (
    <div class="setting">
      <div>
        <label for="ahead">Download the next map during a round</label>
        <p id="ahead-about">{about}</p>
      </div>
      <select id="ahead" class="field" value={String(profile.ahead)} aria-describedby="ahead-about" onChange={event => lobby.remember({ ahead: Number(event.currentTarget.value) })}>
        {aheadRates.map(rate => <option key={rate} value={rate}>{rate ? `Up to ${rate} KB/s` : 'Off'}</option>)}
      </select>
    </div>
  )
}

/** A button that leaves hands the keyboard to what stands in its place: the next button, or the words. */
function useStays<T extends HTMLElement>() {
  const place = useRef<T>(null), here = !!place.current?.contains(document.activeElement)
  useLayoutEffect(() => {
    if (here && !place.current!.contains(document.activeElement)) place.current!.querySelector<HTMLElement>('[tabindex="-1"], button:enabled')?.focus({ preventScroll: true })
  })
  return place
}

/** What the games keep on this device, and a way to get the space back. */
export function Downloads({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog, saving, files, kept, desktop } = state, others = strangers(catalog.games, kept).length
  const held = useStored(lobby, files)
  const [failed, setFailed] = useState(false)
  const active = saving?.state === 'busy'
  const clear = async () => setFailed(await lobby.clearFiles().then(() => false, () => true))
  const row = useStays<HTMLDivElement>()
  return (
    <section class="downloads" aria-label="Downloads">
    <div class="fields">
      <header><h3>This device</h3></header>
      <div class="setting" ref={row}>
        <div>
          <span>Game files</span>
          <p>{held?.persistent === false ? 'Kept until you close this window.' : 'Kept so a map you played opens faster.'} {desktop
            ? 'The app has its own copy, so clearing them costs no download.' : 'Clearing them only means a new download.'}</p>
          {!desktop && <p>{sizes}</p>}
          {failed && <p class="mistake" role="alert">The files could not be cleared. Close other GameLobby windows and try again.</p>}
        </div>
        <div class="row">
          <span class="value" role="status" tabIndex={-1}>{held && (held.bytes ? megabytes(held.bytes) : 'None')}</span>
          {!!held?.bytes && <Confirm ask="Clear all?" label="Clear game files" disabled={active} onConfirm={() => void clear()}>Clear</Confirm>}
        </div>
      </div>
      {!desktop && <NextDownload lobby={lobby} state={state} />}
      {!desktop && Object.keys(kept).length > 1 && (
        <div class="storage">
          <Shares games={catalog.games} kept={kept} />
          {others > 0 && <p class="note">{others === 1 ? 'One game' : `${others} games`} here {others === 1 ? 'is' : 'are'} not in the library of this host.</p>}
        </div>
      )}
    </div>
    <div class="fields">
      <header><h3>{catalog.games.length === 1 ? 'Game' : 'Games'}</h3>{!desktop && <p>A download brings the game itself. Its maps come when you play them, or open the row to pick them.</p>}</header>
      <Library lobby={lobby} state={state} />
    </div>
    </section>
  )
}

/** Which games take the room, the largest first. The list below it says the same in words. */
export function Shares({ games, kept }: { games: Game[]; kept: State['kept'] }) {
  const own = games.flatMap(({ id, name }) => kept[id] ? [{ name, bytes: kept[id].bytes }] : []).sort((a, b) => b.bytes - a.bytes), others = strangers(games, kept)
  return (
    <ol aria-hidden="true">{own.map(({ name, bytes }) => <li key={name} style={{ flexGrow: bytes }} title={`${name}, ${megabytes(bytes)}`}><span>{name}</span></li>)}
      {others.length > 0 && <li style={{ flexGrow: others.reduce((sum, id) => sum + kept[id]!.bytes, 0) }}><span>Other games</span></li>}</ol>
  )
}
/** What is here of games that this host does not have. */
export const strangers = (games: Game[], kept: State['kept']) => Object.keys(kept).filter(id => !games.some(game => game.id === id))

/** Every game with what is here of it. The largest come first, as they were when this page opened, so no row moves under a hand. */
function Library({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, kept, keptBytes, cores, saving, desktop } = state
  const order = useRef<Record<string, number> | null>(null)
  if (!order.current && keptBytes !== null) order.current = Object.fromEntries(Object.entries(kept).map(([id, { bytes }]) => [id, bytes]))
  const size = ({ id }: Game) => order.current?.[id] ?? 0
  return <>{[...games].sort((a, b) => size(b) - size(a)).map(game => desktop
    // The desktop app already holds every game.
    ? <div class="setting" key={game.id}><div><span>{game.name}</span><p>{megabytes(downloadRange(game)[1])} with {maps(game.maps.length)}</p></div><span class="value">Included</span></div>
    : <Ahead key={game.id} game={game} lobby={lobby} saving={saving} held={cores.includes(game.id)} kept={kept[game.id]} />)}</>
}

const maps = (count: number) => count === 1 ? '1 map' : `${count} maps`
/** What of a game is here, or what it takes. */
function extent(game: Game, held: boolean, kept?: Kept): string {
  if (!kept) return `${megabytes(game.coreBytes)}, and ${maps(game.maps.length)}`
  const here = kept.maps.length, all = game.maps.length
  return !held ? `${megabytes(kept.bytes)} here, not complete` : `${megabytes(kept.bytes)} here, ${here ? `with ${here} of ${maps(all)}` : 'without maps'}`
}

type AheadProps = { game: Game; lobby: Lobby; saving: State['saving']; held: boolean; kept?: Kept }

export const failure = (saving: State['saving']) => saving?.full ? 'This browser has no room for every map. Download the one you want to play.' : saving?.outdated ? 'The host has other files now. Reload GameLobby and try again.' : 'The download did not finish.'
/** The map whose download failed, by itself or among all of them. */
const failedMap = (game: Game, saving: State['saving'], kept?: Kept) =>
  saving?.gameId === game.id && saving.state === 'failed' ? game.maps.find(({ id }) => id === (saving.mapId ?? saving.at) && !kept?.maps.includes(id)) : undefined
const sizes = 'Sizes show the space on this device. A download can be smaller.'

/** One game a browser can fetch before the first match, and give back. Its maps open below it. */
function Ahead({ game, lobby, saving, held, kept: files }: AheadProps) {
  // A failed map, or a failed game with all its maps, is about more than the game itself.
  const own = saving?.gameId === game.id && (saving.state === 'busy' || !saving.mapId && !saving.all) ? saving : null
  const kept = held && own?.state !== 'busy'
  // The button leaves when the game is there. A player who was on it stays in the same place.
  const row = useStays<HTMLDivElement>()
  const [open, setOpen] = useState(false), list = `files-${game.id}`
  // Folded, the list does not show which map failed. Then the row does. All maps together failed here in any case, also when none is to blame.
  const whole = saving?.gameId === game.id && saving.state === 'failed' && !!saving.all, map = failedMap(game, saving, files), failed = open ? undefined : map
  return (
    <div class="setting holding" ref={row}>
      <div>
        <span>{game.name}</span>
        <p>{extent(game, held, files)}</p>
        {own?.state === 'failed' && !kept && <p class="mistake" role="alert">{failure(own)}</p>}
        {(failed || whole && !map) && <p class="mistake" role="alert">{failed && `${failed.name}: `}{failure(saving)}</p>}
      </div>
      <div class="row">
        {whole && !saving.full ? <Button label={`Try again: every map in ${game.name}`} onClick={() => void lobby.saveAll(game.id)}>Try again</Button>
          : failed ? <Button label={`Try again: ${failed.name}`} onClick={() => void lobby.saveGame(game.id, failed.id, false)}>Try again</Button>
          : kept ? <span class="value" role="status" tabIndex={-1}>Downloaded</span>
          : <Fetch game={game} lobby={lobby} saving={own || saving?.state === 'busy' ? saving : null} />}
        {files && <Remove game={game} lobby={lobby} saving={saving}>Remove</Remove>}
        <button type="button" class="button quiet unfold" aria-expanded={open} aria-controls={open ? list : undefined} aria-label={`Maps in ${game.name}`} title={`Maps in ${game.name}`} onClick={() => setOpen(!open)}><Icon name="down" /></button>
      </div>
      {open && <ul id={list} aria-label={`Files of the maps in ${game.name}`}>{game.maps.map(map => <MapFiles key={map.id} game={game} map={map} lobby={lobby} saving={saving} kept={files} />)}</ul>}
    </div>
  )
}

/** One map of it, with the room it takes and the same two actions. */
function MapFiles({ game, map, lobby, saving, kept }: Omit<AheadProps, 'held'> & { map: GameMap }) {
  const here = !!kept?.maps.includes(map.id), part = !here && !!kept?.mapBytes[map.id], row = useStays<HTMLLIElement>()
  const own = saving?.gameId === game.id && saving.mapId === map.id ? saving : null
  return (
    <li ref={row}>
      <span>{map.name}{failedMap(game, saving, kept) === map && <small class="mistake" role="alert">{failure(saving)}</small>}</span>
      <small>{own?.state === 'busy' ? `${Math.round(own.progress * 100)}%` : part ? `Part of ${megabytes(map.bytes)}` : megabytes(map.bytes)}{here && ' here'}</small>
      <span class="files">
        {!here && <MapDownload game={game} map={map} lobby={lobby} saving={saving} />}
        {(here || part) && <Remove game={game} map={map} lobby={lobby} saving={saving}>Remove</Remove>}
      </span>
    </li>
  )
}

/** Gives the space back. The files come again with the next round or download. */
export function Remove({ game, map, lobby, saving, children }: { game: Game; map?: GameMap; lobby: Lobby; saving: State['saving']; children: string }) {
  return <Confirm kind="quiet" ask="Remove?" label={`Remove ${map?.name ?? game.name}`} disabled={saving?.state === 'busy' && saving.gameId === game.id}
    onConfirm={() => void lobby.removeFiles(game.id, map?.id)}>{children}</Confirm>
}

/** A game with all its maps, beside its other actions. It leaves when everything is here. */
export function GameDownload({ game, lobby, state: { saving, kept } }: { game: Game; lobby: Lobby; state: State }) {
  const own = saving?.gameId === game.id && !saving.mapId && (saving.state === 'busy' || saving.all) ? saving : null
  const held = kept[game.id], failed = failedMap(game, own, held)
  if (own?.state !== 'busy' && held && game.maps.every(map => held.maps.includes(map.id))) return null
  return (
    <div class="ahead">
      {!own?.full && <Fetch game={game} lobby={lobby} saving={own ?? (saving?.state === 'busy' ? { ...saving, gameId: '' } : null)} start={() => void lobby.saveAll(game.id)}
        // Maps can share files, so the rest is often smaller than their sizes together.
        label={held ? 'Download the rest' : `Download${game.maps.length > 1 ? ' all' : ''} · ${megabytes(downloadRange(game)[1])}`} />}
      {own?.state === 'failed' && <p class="mistake" role="alert">{failed && `${failed.name}: `}{failure(own)}</p>}
    </div>
  )
}

/** One map, with the game itself when that is not here yet. */
export function MapDownload({ game, map, lobby, saving }: { game: Game; map: GameMap; lobby: Lobby; saving: State['saving'] }) {
  const own = saving?.gameId === game.id && saving.mapId === map.id ? saving : null
  const active = own?.state === 'busy'
  const label = active ? `Cancel the ${map.name} download` : `Download ${map.name}`
  return (
    <button type="button" class="star" aria-label={label} title={label} disabled={!active && saving?.state === 'busy'}
      onClick={() => active ? lobby.cancelSaving() : void lobby.saveGame(game.id, map.id, false)}>
      <Icon name={active ? 'close' : own ? 'warning' : 'download'} />
    </button>
  )
}

/** The same for the game and map this party plays, so the launch waits less. It leaves when both are here. */
export function PartyDownload({ lobby, state: { catalog, saving: any, ready, files }, game: current, map }: { lobby: Lobby; state: State; game: Game; map: GameMap }) {
  const known = useStored(lobby, files, current.id, map.id)
  const box = useRef<HTMLDivElement>(null)
  const here = !!box.current?.contains(document.activeElement)
  // One that failed for another map, or from another page, is no business of the party.
  const saving = any?.state === 'failed' && (any.gameId !== current.id || !any.party && any.mapId !== map.id) ? null : any
  const game = saving && catalog.games.find(other => other.id === saving.gameId) || current
  const own = saving?.gameId === game.id ? saving : null
  // It can also be another map, or only a game: from another page, or because the host chose another map since. Its name tells which.
  const other = own && game.id !== current.id ? game.name : own && own.mapId !== map.id && (game.maps.find(({ id }) => id === own.mapId)?.name ?? game.name)
  const wanted = !!own || !!known && ready !== choice(current.id, map.id)
  useLayoutEffect(() => { if (here && !wanted) document.querySelector<HTMLElement>('.stage h2')?.focus({ preventScroll: true }) }, [wanted])
  if (!wanted) return null
  return (
    <div class="ahead" ref={box}>
      {own?.state === 'busy' && other && <span>{other}</span>}
      <Fetch game={game} lobby={lobby} saving={saving} mapId={map.id}
        label={`Download now · ${megabytes(known?.remaining ?? current.coreBytes + map.bytes)}`} />
      {own?.state === 'failed' && <p class="mistake" role="alert">{failure(own)}</p>}
    </div>
  )
}

function Fetch({ game, lobby, saving, label, mapId, start = () => void lobby.saveGame(game.id, mapId) }: Omit<AheadProps, 'held' | 'kept'> & { label?: string; mapId?: string; start?: () => void }) {
  const own = saving?.gameId === game.id ? saving : null
  const active = own?.state === 'busy'
  const failed = own?.state === 'failed'
  // Cancel and Download are two buttons, so a press held on one never acts on the other. The keyboard keeps its place.
  const place = useRef<HTMLSpanElement>(null)
  const here = !!place.current?.contains(document.activeElement)
  useLayoutEffect(() => { if (here) place.current?.querySelector('button')?.focus() }, [active])
  return (
    <>
      {active && <progress value={own!.progress} aria-label={`Downloading ${game.name}`} />}
      {active && <span class="value">{Math.round(own!.progress * 100)}%</span>}
      <span class="place" ref={place}><Button key={active ? 'cancel' : 'fetch'} label={active ? `Cancel the ${game.name} download` : failed ? `Try again: ${game.name}` : label ?? `Download ${game.name}`}
        hint={label && !active && !failed ? sizes : undefined} disabled={!active && saving?.state === 'busy'}
        onClick={() => active ? lobby.cancelSaving() : start()}>
        {active ? 'Cancel' : failed ? 'Try again' : label ?? 'Download'}
      </Button></span>
    </>
  )
}
