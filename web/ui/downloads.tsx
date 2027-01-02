import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import { choice, upcoming, type Lobby, type State } from '../lobby'
import { downloadRange } from '../library'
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

/** What the games keep on this device, and a way to get the space back. */
export function Downloads({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog, saving, cores, files, desktop } = state
  const held = useStored(lobby, files)
  const [failed, setFailed] = useState(false)
  const active = saving?.state === 'busy'
  const clear = async () => setFailed(await lobby.clearFiles().then(() => false, () => true))
  return (
    <section class="fields" aria-label="Downloads">
      <header><h3>Downloads</h3></header>
      {/* The desktop app already holds every game. */}
      {!desktop && catalog.games.map(game => (
        <Ahead key={game.id} game={game} lobby={lobby} saving={saving} held={cores.includes(game.id)} />
      ))}
      {!desktop && <NextDownload lobby={lobby} state={state} />}
      <div class="setting">
        <div>
          <span>Game files</span>
          <p>{held?.persistent === false ? 'Kept until you close this window.' : 'Kept so a map you played opens faster.'} {desktop
            ? 'The app has its own copy, so clearing them costs no download.' : 'Clearing them only means a new download.'}</p>
          {!desktop && <p>{sizes}</p>}
          {failed && <p class="mistake" role="alert">The files could not be cleared. Close other GameLobby windows and try again.</p>}
        </div>
        <div class="row">
          <span class="value" role="status">{held && (held.bytes ? megabytes(held.bytes) : 'None')}</span>
          {!!held?.bytes && <Confirm ask="Clear all?" label="Clear game files" disabled={active} onConfirm={() => void clear()}>Clear</Confirm>}
        </div>
      </div>
    </section>
  )
}

type AheadProps = { game: Game; lobby: Lobby; saving: State['saving']; held: boolean }

export const failure = (saving: State['saving']) => saving?.full ? 'This browser has no room for every map. Download the one you want to play.' : saving?.outdated ? 'The host has other files now. Reload GameLobby and try again.' : 'The download did not finish.'
const sizes = 'Sizes show the space on this device. A download can be smaller.'

/** One game a browser can fetch before the first match. */
function Ahead({ game, lobby, saving, held }: AheadProps) {
  // A failed map, or a failed game with all its maps, asks for more than this row offers to try again.
  const own = saving?.gameId === game.id && (saving.state === 'busy' || !saving.mapId && !saving.all) ? saving : null
  const kept = held && own?.state !== 'busy'
  // The button leaves when the game is there. A player who was on it stays in the same place.
  const row = useRef<HTMLDivElement>(null)
  const status = useRef<HTMLSpanElement>(null)
  const here = !!row.current?.contains(document.activeElement)
  useLayoutEffect(() => { if (here && kept) status.current?.focus() }, [kept])
  return (
    <div class="setting" ref={row}>
      <div>
        <span>{game.name}</span>
        <p>{megabytes(game.coreBytes)}. Maps download when you play them, or ahead in a party.</p>
        {own?.state === 'failed' && !kept && <p class="mistake" role="alert">{failure(own)}</p>}
      </div>
      <div class="row">
        {kept ? <span ref={status} class="value" role="status" tabIndex={-1}>Downloaded</span>
          : <Fetch game={game} lobby={lobby} saving={own || saving?.state === 'busy' ? saving : null} />}
      </div>
    </div>
  )
}

/** A game with all its maps, beside its other actions. It leaves when everything is here. */
export function GameDownload({ game, lobby, state: { saving, kept } }: { game: Game; lobby: Lobby; state: State }) {
  const own = saving?.gameId === game.id && !saving.mapId && (saving.state === 'busy' || saving.all) ? saving : null
  const held = kept[game.id]
  if (own?.state !== 'busy' && held && game.maps.every(map => held.maps.includes(map.id))) return null
  return (
    <div class="ahead">
      {!own?.full && <Fetch game={game} lobby={lobby} saving={own ?? (saving?.state === 'busy' ? { ...saving, gameId: '' } : null)} start={() => void lobby.saveAll(game.id)}
        // Maps can share files, so the rest is often smaller than their sizes together.
        label={held ? 'Download the rest' : `Download${game.maps.length > 1 ? ' all' : ''} · ${megabytes(downloadRange(game)[1])}`} />}
      {own?.state === 'failed' && <p class="mistake" role="alert">{failure(own)}</p>}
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

function Fetch({ game, lobby, saving, label, mapId, start = () => void lobby.saveGame(game.id, mapId) }: Omit<AheadProps, 'held'> & { label?: string; mapId?: string; start?: () => void }) {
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
