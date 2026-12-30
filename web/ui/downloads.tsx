import { useEffect, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import type { Lobby, State } from '../lobby'
import { clearPackageCache, packageStorage } from '../packages'
import { megabytes } from '../rules'
import { Confirm } from './confirm'
import { Button } from './controls'

/** What the games keep on this device, and a way to get the space back. */
export function Downloads({ lobby, state: { catalog, saving, desktop } }: { lobby: Lobby; state: State }) {
  const [held, setHeld] = useState<Awaited<ReturnType<typeof packageStorage>> | null>(null)
  const [failed, setFailed] = useState(false)
  const active = !!saving && !saving.failed
  const measure = () => packageStorage().then(setHeld)
  useEffect(() => void measure(), [active])

  async function clear() {
    setFailed(await clearPackageCache().then(() => false, () => true))
    await measure()
  }
  return (
    <section class="fields" aria-label="Downloads">
      <header><h3>Downloads</h3></header>
      {/* The desktop app already holds every game. */}
      {!desktop && catalog.games.map(game => (
        <Ahead key={game.id} game={game} lobby={lobby} saving={saving} held={!!held?.cores.includes(game.id)} />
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
  const active = !!own && !own.failed
  const failed = !!own?.failed
  return (
    <div class="setting">
      <div>
        <span>{game.name}</span>
        <p>{megabytes(game.coreBytes)}. Maps still download when you play them.</p>
        {failed && <p class="mistake" role="alert">The download did not finish.</p>}
      </div>
      <div class="row">
        {active && <progress value={own.progress} aria-label={`Downloading ${game.name}`} />}
        {active ? <span class="value">{Math.round(own.progress * 100)}%</span> : held && <span class="value" role="status">Downloaded</span>}
        {(active || !held) && (
          <Button label={active ? `Cancel the ${game.name} download` : failed ? `Try again: ${game.name}` : `Download ${game.name}`}
            disabled={!active && !!saving && !saving.failed}
            onClick={() => active ? lobby.cancelSaving() : void lobby.saveGame(game.id)}>
            {active ? 'Cancel' : failed ? 'Try again' : 'Download'}
          </Button>
        )}
      </div>
    </div>
  )
}
