import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Game, Match, Player, Settings } from '../../sdk/index'
import type { Room } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { contenders, findGame, findMap, modeName, stagePercent, stageText, stoppedAdvice, pausedAdvice, type Contender, type LoadingStage } from '../rules'
import { GameControls } from './bindings'
import { Button, Facts, Notice } from './controls'
import { Confirm } from './confirm'
import { NextDownload } from './downloads'
import { GuideButton } from './guide'
import { Icon } from './icons'
import { InternetSharing } from './internet'
import { KeyList } from './keys'
import { Members } from './members'
import { LeaveServer } from './server'
import { Mark, Unsaved } from './shell'

/** The only thing the lobby shows during a match. The game covers it while it holds the mouse. */
export function MatchBar({ lobby, state, room, match }: { lobby: Lobby; state: State; room: Room; match: Match }) {
  const [open, setOpen] = useState<'' | 'preferences' | 'players'>('')
  const { catalog, link, selfId, interrupted } = state
  const game = findGame(catalog, match.gameId)
  const fields = game?.localSettings ?? []
  const map = findMap(catalog, match)
  const isHost = room.hostId === selfId, watching = room.spectators.includes(selfId)
  const reading = !!state.guide && !state.guide.page
  // Both have the same place.
  useLayoutEffect(() => { if (reading) setOpen('') }, [reading])
  const sharing = state.internet && state.internet.state !== 'off' ? state.internet : null
  /** The keys belong to a running game. Before that, focus returns to where it came from. */
  function close() {
    setOpen('')
    const opener = document.getElementById('open-' + open)
    const game = room.phase === 'playing' ? document.querySelector('iframe') : null
    // Firefox refuses to focus a sandboxed frame while it handles a key. Whatever took the focus since then keeps it.
    setTimeout(() => {
      const now = document.activeElement
      if (now !== document.body && now !== opener) return
      // Players can disappear with its panel when the host is alone, or when the window narrows.
      const next = [game, opener, document.getElementById('open-preferences'), document.querySelector<HTMLElement>('.matchbar h1')]
        .find(node => node?.isConnected && node.checkVisibility())
      next?.focus({ preventScroll: true })
    })
  }
  const toggle = (sheet: 'preferences' | 'players') => {
    if (open === sheet) return close()
    if (reading) lobby.closeGuide()
    setOpen(sheet)
  }
  /** A host can send somebody away at any moment. The panel stays when the last one goes. */
  const sends = isHost && (!!room.publicServer || room.players.length > 1)
  const people = (
    <>
      {/* A block can fail, and then the player is still there. */}
      {state.problem && <Notice text={state.problem} onClose={lobby.dismiss} />}
      <Members lobby={lobby} state={state} room={room} />
      {isHost && room.players.length > 1 && <p class="note">{room.publicServer ? 'A blocked player stays out until the server closes, but a guest without an account can come back as somebody new.'
        : 'Somebody you remove can come back with an invitation that still works.'}</p>}
    </>
  )
  return (
    <>
      <header class="matchbar">
        <Mark />
        <h1 tabIndex={-1}>{map?.name}</h1>
        {/* Somebody who watches can have missed the start. */}
        {room.phase === 'playing' && !watching && <Elapsed key={match.id} />}
        <div class="report">
          {link === 'reconnecting' ? <span class="mistake" role="alert">Connection lost. Trying again</span>
            : room.phase === 'playing' && <>
              {watching && <span class="practice">Watching</span>}
              {room.practice && <span class="practice">Practice</span>}
              <Scoreline state={state} room={room} match={match} />
            </>}
        </div>
        {(sends || isHost && open === 'players') && !interrupted && <Button id="open-players" kind="quiet" icon="party" hint="Players" expanded={open === 'players'} onClick={() => toggle('players')}>Players</Button>}
        {(fields.length > 0 || sharing || !state.desktop) && !interrupted && <Button id="open-preferences" kind="quiet" icon="settings" hint="Preferences" expanded={open === 'preferences'} onClick={() => toggle('preferences')}>Preferences</Button>}
        {game && map && <GuideButton lobby={lobby} state={state} game={game} map={map} />}
        {isHost && <Confirm kind="quiet" icon="stop" hint="End match" ask="End for everyone?" disabled={link !== 'online'} onConfirm={() => lobby.send({ type: 'return' })}>End match</Confirm>}
        {watching ? <Button kind="quiet" icon="leave" hint="Stop watching" disabled={link !== 'online'} onClick={() => lobby.send({ type: 'spectate', spectating: false })}>Stop watching</Button>
          : room.publicServer ? <LeaveServer lobby={lobby} own={isHost} home={!!state.home} />
          : <Confirm kind="quiet" icon="leave" hint="Leave" ask="Leave the party?" onConfirm={lobby.leave}>Leave</Confirm>}
      </header>
      {(room.phase === 'loading' || watching && !state.started) && !interrupted && <Loading key={match.id} lobby={lobby} room={room} match={match} state={state} values={lobby.localSettings(match.gameId)} />}
      {interrupted && (
        <main class="loading"><Notice text={stoppedAdvice(game?.name ?? 'The game', interrupted, watching)} /></main>
      )}
      {open === 'preferences' && !interrupted && (
        <Sheet key="preferences" title="Preferences" lobby={lobby} state={state} steady={`${!sharing} ${room.players.length}`} onClose={close}>
          {/* A phone has no room for a button of its own beside the scores. */}
          {sends && <div class="folded">{people}</div>}
          {sharing && <InternetSharing lobby={lobby} internet={sharing} />}
          {!state.desktop && (
            <section class="fields" aria-label="Downloads">
              <header><h3>Downloads</h3></header>
              <NextDownload lobby={lobby} state={state} />
            </section>
          )}
          {game && <GameControls scope="match" lobby={lobby} state={state} game={game} />}
        </Sheet>
      )}
      {open === 'players' && !interrupted && <Sheet key="players" title="Players" lobby={lobby} state={state} steady={room.players.length} onClose={close}>
        {people}
      </Sheet>}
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

function Sheet({ title, lobby, state, steady, onClose, children }: { title: string; lobby: Lobby; state: State; /** Changes when controls in here can leave. */ steady: unknown; onClose: () => void; children: ComponentChildren }) {
  const sheet = useRef<HTMLElement>(null)
  useLayoutEffect(() => sheet.current?.focus(), [])
  // Controls leave when sharing ends or a player goes. Whoever was on them stays in this panel.
  useLayoutEffect(() => { if (document.activeElement === document.body) sheet.current?.focus() }, [steady])
  // So do some when the window or the scale changes.
  useLayoutEffect(() => {
    const watch = new ResizeObserver(() => {
      const at = document.activeElement
      if (!at || at === document.body || !at.checkVisibility()) sheet.current?.focus()
    })
    for (const node of [document.body, sheet.current!]) watch.observe(node)
    return () => watch.disconnect()
  }, [])
  return (
    <aside ref={sheet} class="sheet" aria-label={title} tabIndex={-1} onKeyDown={event => event.key === 'Escape' && onClose()}>
      {state.unsaved && <Unsaved lobby={lobby} />}
      <div>
        {children}
        <Button onClick={onClose}>Close</Button>
      </div>
    </aside>
  )
}

/** How long the preparation may stand still before the lobby says that this happens. */
const patience = 10_000
const calm = 'This can take a while on some devices.'

/** Covers the game until everyone is ready, so no game needs a loading screen of its own. */
function Loading({ lobby, room, match, state: { catalog, progress, preparation, prepared, selfId, desktop, link, paused, held }, values }:
  { lobby: Lobby; room: Room; match: Match; state: State; values: Settings }) {
  const map = findMap(catalog, match), watching = room.spectators.includes(selfId), playing = room.phase === 'playing'
  // Rounded down, so a step that still has work never looks finished. 0.29 * 100 is just below 29.
  const percent = (fraction: number) => Math.floor(fraction * 100 + 1e-6)
  const own: LoadingStage = progress < 1 ? { step: 'download', percent: percent(progress) }
    : { step: 'prepare', ...(preparation !== null && { percent: percent(preparation) }) }
  const ready = (player: Player) => room.ready.includes(player.id) && !room.disconnected.includes(player.id)
  const self = match.players.find(player => player.id === selfId)
  const done = watching ? prepared : !!self && ready(self)
  const words = stageText(own, !desktop)
  const share = done ? 100 : own.percent
  // Where the preparation is, and where it last stood still for long. Any progress makes these differ.
  const at = own.step === 'prepare' && !done && !held ? `${own.percent}` : ''
  const [stuck, setStuck] = useState('')
  useEffect(() => {
    if (!at) return
    const timer = setTimeout(() => setStuck(at), patience)
    return () => clearTimeout(timer)
  }, [at])
  const slow = !!at && at === stuck
  const step = done ? 'Ready. Waiting for the others.' : words === 'Preparing' ? 'Preparing the map' : words
  const still = 'Still preparing the map'
  /** This device knows more about itself than the room does. */
  function status(player: Player): string {
    if (ready(player)) return 'Ready'
    if (room.disconnected.includes(player.id)) return 'Reconnecting'
    if (held && player.id === selfId) return 'Paused'
    const stage = player.id === selfId ? own : room.loading?.[player.id]
    return stage ? `${stageText(stage, player.id === selfId && !desktop)} ${stagePercent(stage)}`.trim() : 'Loading'
  }
  const row = (player: Player) => playing ? <li key={player.id}><i /><span>{player.name}</span></li> : (
    <li key={player.id} class={player.id === selfId ? 'self' : ''}>
      {ready(player) ? <Icon name="check" /> : <i />}
      <span>{player.name}</span><small>{status(player)}</small>
    </li>
  )
  return (
    <main class="loading" tabIndex={0}>
      <section class="stage">
        <img class="art" src={map?.image} alt="" />
        <div>
          <p class="tag">{findGame(catalog, match.gameId)?.name}</p>
          <h2>{map?.name}</h2>
          <Facts items={[map && modeName(map, match.modeId), map?.format]} />
          <p>{map?.description}</p>
        </div>
      </section>
      {held ? (
        <Notice text={`${pausedAdvice(findGame(catalog, paused)?.name ?? 'a game', !!desktop)}${watching ? '' : room.publicServer ? ' The others are waiting for you.' : ' Your party is waiting for you.'}`}>
          <Button kind="primary" disabled={link !== 'online'} onClick={lobby.resume}>{watching ? 'Watch' : 'Start game'}</Button>
        </Notice>
      ) : <>
      {/* Another bar for another step, so none of them ever runs back. Without a measurement it has no value at all,
          and a new bar is the only way to that: Preact turns a value it takes away into 0. */}
      <progress key={own.step + (share === undefined)} max={100} value={share} aria-label={own.step === 'download' ? desktop ? 'Loading' : 'Download' : 'Preparation'} />
      <p class="step">
        <span role={stuck ? undefined : 'status'}>{slow ? still : step}</span>
        {!done && stagePercent(own) && `, ${stagePercent(own)}`}
      </p>
      <p class="note calm">{slow && calm}</p>
      {/* From the first standstill on this speaks for the line above: a screen reader hears it once, however often it returns. */}
      <span class="heard" role="status">{stuck && (slow || (at && own.percent !== 100) ? `${still}. ${calm}` : step)}</span>
      </>}
      {map?.teams.length ? (
        <div class="sides">
          {map.teams.map(team => (
            <div key={team.id}>
              <h3><i class="swatch" style={{ background: team.color }} /><span>{team.name}</span></h3>
              <ul>{match.players.filter(player => player.team === team.id).map(row)}</ul>
            </div>
          ))}
        </div>
      ) : <ul>{match.players.map(row)}</ul>}
      {!watching && <KeyList fields={findGame(catalog, match.gameId)?.localSettings ?? []} values={values} />}
    </main>
  )
}

function Scoreline({ state, room, match }: { state: State; room: Room; match: Match }) {
  const all = findMap(state.catalog, match)?.teams ?? [], scored = (id: string) => room.teamScores[id] ?? 0
  // Four teams fit every window. Of more, the bar shows the best three and the player's own, and the result shows all.
  const mine = match.players.find(({ id }) => id === state.selfId)?.team
  const best = all.length > 4 ? [...all].sort((a, b) => Number(b.id === mine) - Number(a.id === mine) || scored(b.id) - scored(a.id)).slice(0, 4) : all
  const teams = all.filter(team => best.includes(team))
  // A narrow bar makes the scores smaller when they are long.
  const sized = (scores: number[]) => ({ '--tallies': scores.length, '--digits': scores.join('').length })
  if (teams.length) return <>{teams.map(team => (
    <span key={team.id} class="tally" style={sized(teams.map(({ id }) => scored(id)))}><i class="swatch" style={{ background: team.color }} />
      <span class="full">{team.name}</span><span class="initial" aria-hidden="true">{[...team.name][0]}</span><b>{scored(team.id)}</b></span>
  ))}</>
  const ranked = contenders(match.players, room.computerPlayers).sort((a, b) => (room.scores[b.id] ?? 0) - (room.scores[a.id] ?? 0))
  const shown = ranked.filter((player, rank) => rank < 3 || player.id === state.selfId)
  // Keep this player and their best rival, or the two leaders for a spectator.
  const self = ranked.find(player => player.id === state.selfId)
  const leaders = ranked.filter(player => player !== self).slice(0, self ? 1 : 2)
  const rank = (player: Contender) => player === self ? 'self' : leaders.includes(player) ? '' : 'extra'
  const style = sized(shown.filter(player => rank(player) !== 'extra').map(({ id }) => room.scores[id] ?? 0))
  return <>{shown.map(player => (
    <span key={player.id} class={`tally ${rank(player)}`} style={style}><span class="name">{player.name}</span>{player.bot && <small>bot</small>}<b>{room.scores[player.id] ?? 0}</b></span>
  ))}</>
}
