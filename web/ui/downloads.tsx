import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import type { Lobby, State } from '../lobby'
import { packageStorage } from '../packages'
import { megabytes } from '../rules'
import { Confirm } from './confirm'
import { Button } from './controls'

/** Looks at the stored files now, after every change and when the player returns. Null until the first answer. */
function useStored(lobby: Lobby, files: number) {
  const [held, setHeld] = useState<Awaited<ReturnType<typeof packageStorage>> | null>(null)
  const latest = useRef(0)
  useEffect(() => {
    async function measure() {
      const turn = ++latest.current
      const found = await packageStorage()
      // A slow answer must not replace a newer one.
      if (turn !== latest.current) return
      setHeld(found)
      lobby.found(found.cores, files)
    }
    void measure()
    // Another window can also change the files by playing.
    window.addEventListener('focus', measure)
    return () => {
      latest.current++
      window.removeEventListener('focus', measure)
    }
  }, [files])
  return held
}

/** What the games keep on this device, and a way to get the space back. */
export function Downloads({ lobby, state: { catalog, saving, cores, files, desktop } }: { lobby: Lobby; state: State }) {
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
      <div class="setting">
        <div>
          <span>Game files</span>
          <p>{held?.persistent === false ? 'Kept until you close this window.' : 'Kept so a map you played opens faster.'} {desktop
            ? 'The app has its own copy, so clearing them costs no download.' : 'Clearing them only means a new download.'}</p>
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

const failure = 'The download did not finish.'

/** One game a browser can fetch before the first match. */
function Ahead({ game, lobby, saving, held }: AheadProps) {
  const own = saving?.gameId === game.id ? saving : null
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
        <p>{megabytes(game.coreBytes)}. Maps still download when you play them.</p>
        {own?.state === 'failed' && <p class="mistake" role="alert">{failure}</p>}
      </div>
      <div class="row">
        {kept ? <span ref={status} class="value" role="status" tabIndex={-1}>Downloaded</span>
          : <Fetch game={game} lobby={lobby} saving={saving} />}
      </div>
    </div>
  )
}

/** The same for the game this party plays, so the first launch waits less. It leaves when it is done. */
export function PartyDownload({ lobby, state: { catalog, saving, cores, files }, game: current }: { lobby: Lobby; state: State; game: Game }) {
  const known = useStored(lobby, files)
  const box = useRef<HTMLDivElement>(null)
  const here = !!box.current?.contains(document.activeElement)
  // One that began before the host chose another game goes on, and can still be stopped here.
  const game = saving?.state === 'busy' && catalog.games.find(other => other.id === saving.gameId) || current
  const own = saving?.gameId === game.id ? saving : null
  const wanted = !!own || !!known && !cores.includes(game.id)
  useLayoutEffect(() => { if (here && !wanted) document.querySelector<HTMLElement>('.stage h2')?.focus({ preventScroll: true }) }, [wanted])
  if (!wanted) return null
  return (
    <div class="ahead" ref={box}>
      {game !== current && <span>{game.name}</span>}
      <Fetch game={game} lobby={lobby} saving={saving} label={`Download now · ${megabytes(game.coreBytes)}`} />
      {own?.state === 'failed' && <p class="mistake" role="alert">{failure}</p>}
    </div>
  )
}

function Fetch({ game, lobby, saving, label }: Omit<AheadProps, 'held'> & { label?: string }) {
  const own = saving?.gameId === game.id ? saving : null
  const active = own?.state === 'busy'
  const failed = own?.state === 'failed'
  return (
    <>
      {active && <progress value={own!.progress} aria-label={`Downloading ${game.name}`} />}
      {active && <span class="value">{Math.round(own!.progress * 100)}%</span>}
      <Button label={active ? `Cancel the ${game.name} download` : failed ? `Try again: ${game.name}` : label ?? `Download ${game.name}`}
        disabled={!active && saving?.state === 'busy'}
        onClick={() => active ? lobby.cancelSaving() : void lobby.saveGame(game.id)}>
        {active ? 'Cancel' : failed ? 'Try again' : label ?? 'Download'}
      </Button>
    </>
  )
}
