import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import type { Lobby, State } from '../lobby'
import { packageStorage } from '../packages'
import { megabytes } from '../rules'
import { Confirm } from './confirm'
import { Button } from './controls'

/** What the games keep on this device, and a way to get the space back. */
export function Downloads({ lobby, state: { catalog, saving, cores, files, desktop } }: { lobby: Lobby; state: State }) {
  const [held, setHeld] = useState<Awaited<ReturnType<typeof packageStorage>> | null>(null)
  const [failed, setFailed] = useState(false)
  const latest = useRef(0)
  const active = saving?.state === 'busy'
  useEffect(() => {
    async function measure() {
      const turn = ++latest.current
      const found = await packageStorage()
      // A slow answer must not replace a newer one.
      if (turn !== latest.current) return
      setHeld(found)
      lobby.found(found.cores)
    }
    void measure()
    // Another window can also change the files by playing.
    window.addEventListener('focus', measure)
    return () => {
      latest.current++
      window.removeEventListener('focus', measure)
    }
  }, [files])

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
          <p>{held?.persistent === false ? 'Kept until you close this window.' : 'Kept so a map you played opens faster.'} Clearing them only means a new download.</p>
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

/** One game a browser can fetch before the first match. */
function Ahead({ game, lobby, saving, held }: { game: Game; lobby: Lobby; saving: State['saving']; held: boolean }) {
  const own = saving?.gameId === game.id ? saving : null
  const active = own?.state === 'busy'
  const failed = own?.state === 'failed'
  const kept = !active && (held || own?.state === 'done')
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
        {failed && <p class="mistake" role="alert">The download did not finish.</p>}
      </div>
      <div class="row">
        {active && <progress value={own!.progress} aria-label={`Downloading ${game.name}`} />}
        {active ? <span class="value">{Math.round(own!.progress * 100)}%</span> : kept && <span ref={status} class="value" role="status" tabIndex={-1}>Downloaded</span>}
        {!kept && (
          <Button label={active ? `Cancel the ${game.name} download` : failed ? `Try again: ${game.name}` : `Download ${game.name}`}
            disabled={!active && saving?.state === 'busy'}
            onClick={() => active ? lobby.cancelSaving() : void lobby.saveGame(game.id)}>
            {active ? 'Cancel' : failed ? 'Try again' : 'Download'}
          </Button>
        )}
      </div>
    </div>
  )
}
