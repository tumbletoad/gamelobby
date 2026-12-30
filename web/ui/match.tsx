import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Match, Player, Setting, Settings } from '../../sdk/index'
import type { Internet } from '../../desktop/bridge'
import type { Room } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { contenders, findGame, findMap, type Contender } from '../rules'
import { Button, DeviceFields, Facts, Notice } from './controls'
import { Confirm } from './confirm'
import { Icon } from './icons'
import { InternetSharing } from './internet'
import { KeyList } from './keys'
import { Mark, Unsaved } from './shell'

/** The only thing the lobby shows during a match. The game covers it while it holds the mouse. */
export function MatchBar({ lobby, state, room, match }: { lobby: Lobby; state: State; room: Room; match: Match }) {
  const [open, setOpen] = useState(false)
  const { catalog, link, selfId, interrupted } = state
  const fields = findGame(catalog, match.gameId)?.localSettings ?? []
  const isHost = room.hostId === selfId
  const sharing = state.internet && state.internet.state !== 'off' ? state.internet : null
  /** The keys belong to a running game. Before that, focus returns to where it came from. */
  function close() {
    setOpen(false)
    const next = room.phase === 'playing' ? document.querySelector('iframe') : document.getElementById('open-preferences')
    // Firefox refuses to focus a sandboxed frame while it handles a key. Whatever took the focus since then keeps it.
    setTimeout(() => {
      const now = document.activeElement
      if (now === document.body || now?.id === 'open-preferences') next?.focus({ preventScroll: true })
    })
  }
  return (
    <>
      <header class="matchbar">
        <Mark />
        <h1 tabIndex={-1}>{findMap(catalog, match)?.name}</h1>
        {room.phase === 'playing' && <Elapsed key={match.id} />}
        <div class="report">
          {link === 'reconnecting' ? <span class="mistake" role="alert">Connection lost. Trying again</span>
            : room.phase === 'playing' && <>
              {room.practice && <span class="practice">Practice</span>}
              <Scoreline state={state} room={room} match={match} />
            </>}
        </div>
        {(fields.length > 0 || sharing) && !interrupted && (
          <Button id="open-preferences" kind="quiet" icon="settings" expanded={open} onClick={() => open ? close() : setOpen(true)}>Preferences</Button>
        )}
        {isHost && <Confirm kind="quiet" icon="stop" ask="End for everyone?" disabled={link !== 'online'} onConfirm={() => lobby.send({ type: 'return' })}>End match</Confirm>}
        <Confirm kind="quiet" icon="leave" ask="Leave the party?" onConfirm={lobby.leave}>Leave</Confirm>
      </header>
      {room.phase === 'loading' && <Loading room={room} match={match} state={state} values={lobby.localSettings(match.gameId)} />}
      {interrupted && (
        <main class="loading"><Notice text="The game stopped on this device. You can stay for the result or leave." /></main>
      )}
      {open && !interrupted && <Sheet lobby={lobby} sharing={sharing} unsaved={state.unsaved} gameId={match.gameId} fields={fields} onClose={close} />}
    </>
  )
}

/** Counts from the moment this device saw the round start, so no other clock matters. */
function Elapsed() {
  const [start] = useState(() => performance.now())
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.round((performance.now() - start) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [])
  return <span class="elapsed" role="timer" aria-label="Time played">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
}

function Sheet({ lobby, sharing, unsaved, gameId, fields, onClose }: { lobby: Lobby; sharing: Internet | null; unsaved: boolean; gameId: string; fields: Setting[]; onClose: () => void }) {
  const sheet = useRef<HTMLElement>(null)
  useLayoutEffect(() => sheet.current?.focus(), [])
  // The controls for sharing leave when it ends. Whoever was on them stays in this panel.
  useLayoutEffect(() => { if (document.activeElement === document.body) sheet.current?.focus() }, [!sharing])
  return (
    <aside ref={sheet} class="sheet" aria-label="Preferences" tabIndex={-1} onKeyDown={event => event.key === 'Escape' && onClose()}>
      {unsaved && <Unsaved lobby={lobby} />}
      <div>
        {sharing && <InternetSharing lobby={lobby} internet={sharing} />}
        <DeviceFields scope="match" title="Preferences" fields={fields} values={lobby.localSettings(gameId)}
          onChange={(id, value) => lobby.personalize(gameId, 'local', id, value)} />
        <Button onClick={onClose}>Close</Button>
      </div>
    </aside>
  )
}

/** Covers the game until everyone is ready, so no game needs a loading screen of its own. */
function Loading({ room, match, state: { catalog, progress, selfId }, values }:
  { room: Room; match: Match; state: State; values: Settings }) {
  const map = findMap(catalog, match)
  const percent = Math.round(progress * 100)
  const ready = (player: Player) => room.ready.includes(player.id)
  const self = match.players.find(player => player.id === selfId)
  const step = self && ready(self) ? 'Ready. Waiting for the others.' : percent < 100 ? `Downloading, ${percent}%` : 'Preparing the map'
  return (
    <main class="loading" tabIndex={0}>
      <section class="stage">
        <img class="art" src={map?.image} alt="" />
        <div>
          <p class="tag">{findGame(catalog, match.gameId)?.name}</p>
          <h2>{map?.name}</h2>
          <Facts items={[map?.format]} />
          <p>{map?.description}</p>
        </div>
      </section>
      <progress max={100} value={percent} aria-label="Download" />
      <p class="step" role="status">{step}</p>
      <ul>
        {match.players.map(player => (
          <li key={player.id} class={ready(player) ? 'ready' : ''}>
            {ready(player) ? <Icon name="check" /> : <i />}
            <span>{player.name}</span><small>{ready(player) ? 'Ready' : room.disconnected.includes(player.id) ? 'Reconnecting' : 'Loading'}</small>
          </li>
        ))}
      </ul>
      <KeyList fields={findGame(catalog, match.gameId)?.localSettings ?? []} values={values} />
    </main>
  )
}

function Scoreline({ state, room, match }: { state: State; room: Room; match: Match }) {
  const teams = findMap(state.catalog, match)?.teams ?? []
  if (teams.length) return <>{teams.map(team => (
    <span key={team.id} class="tally"><i class="swatch" style={{ background: team.color }} />
      <span class="full">{team.name}</span><span class="initial" aria-hidden="true">{[...team.name][0]}</span><b>{room.teamScores[team.id] ?? 0}</b></span>
  ))}</>
  const ranked = contenders(match.players, room.computerPlayers).sort((a, b) => (room.scores[b.id] ?? 0) - (room.scores[a.id] ?? 0))
  const shown = ranked.filter((player, rank) => rank < 3 || player.id === state.selfId)
  // A narrow bar keeps this player and the best of the others.
  const rival = ranked.find(player => player.id !== state.selfId)
  const rank = (player: Contender) => player.id === state.selfId ? 'self' : player === rival ? '' : 'extra'
  return <>{shown.map(player => (
    <span key={player.id} class={`tally ${rank(player)}`}><span class="name">{player.name}</span>{player.bot && <small>bot</small>}<b>{room.scores[player.id] ?? 0}</b></span>
  ))}</>
}
