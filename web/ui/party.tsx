import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog, Game } from '../../sdk/index'
import { queueLimit, selectedRoom, selectionKey, type Result, type Room, type SelectedRoom, type TeamPolicy } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { fitSettings } from '../profile'
import { askable, company, contenders, fallback, findGame, findMap, inputCaution, launchBlocker, modeName, partyFields, partySizes, pausedAdvice, players as playerCount, seatCap, teamsAreDrawn, unevenTeams, unfit, type GameMap } from '../rules'
import { fitsGroup } from '../library'
import { Confirm } from './confirm'
import { GameControls } from './bindings'
import { Columns } from './columns'
import { Button, clickOnce, Facts, Fields, follow, forOthers, Notice, Segments, selects, Switch } from './controls'
import { PartyDownload } from './downloads'
import { GuideButton } from './guide'
import { startMap } from './game'
import { lastPlayed } from './games'
import { InternetInvite, Renew, useEnding } from './internet'
import { MapPicker } from './maps'
import { Controls, Platforms } from './marks'
import { Members } from './members'
import { PlaceAction, Places, seatsOn } from './places'
import { Name } from './preferences'
import { Countdown, startText, UpNext } from './queue'
import { Results, sameSetup, verdict } from './results'
import { ServerRoom } from './server'
import { Away, Visit } from './visit'

export function Party({ lobby, state, room }: { lobby: Lobby; state: State; room: Room }) {
  // Counts the times the list of maps opened, and is 0 while it is closed. A browser tells late that a list closed, and by then the next one can be open.
  const [picking, setPicking] = useState(0)
  const [tab, setTab] = useState<Tab>('match'), [view, setView] = useState<View>('result')
  const { catalog, selfId, link, problem, paused, due } = state
  useFocusAcrossRounds(room.phase === 'lobby')
  // A friend can take the last game back while the host looks at its maps.
  useEffect(() => { if (!room.gameId) setPicking(0) }, [room.gameId])
  if (!selectedRoom(room)) return <Gathering lobby={lobby} state={state} room={room} />
  if (room.publicServer) return <ServerRoom lobby={lobby} state={state} room={room} server={room.publicServer} />
  const game = findGame(catalog, room.gameId)
  const map = findMap(catalog, room)
  if (!game || !map) return <Notice text="This party plays something your version does not have. Reload GameLobby." />

  const resting = room.phase === 'lobby'
  const isHost = room.hostId === selfId
  const host = room.players.find(player => player.id === room.hostId)
  // Nothing about a round can change while it runs. Whoever has no place in it can still see it here.
  const online = link === 'online', open = online && resting
  const seated = room.seats.includes(selfId), watching = room.spectators.includes(selfId), full = room.seats.length >= map.maxPlayers
  const out = !seated && !watching && room.sittingOut.includes(selfId)
  const next = out ? 'You are sitting out.' : 'You are waiting for a place.'
  // Nothing starts while the party still answers about a server. Only the leader can end that.
  const asked = resting ? room.proposal : undefined
  const blocker = !online ? (seated ? lost : reconnecting) : !resting ? room.phase === 'loading' ? 'The round is loading.' : `A round is running. ${next}`
    : asked ? isHost ? 'Cancel the visit before starting a round.' : `Waiting for ${host?.name} to decide about the server.`
    : room.visiting && !isHost ? awaited(room) : launchBlocker(room, map)
  const watchHint = online && game.spectators && !seated && !out && !watching ? ' Watching takes you off the waiting list.' : ''
  const { bots, alone } = company(room, game, map)
  const coming = room.advanceAt !== undefined
  const joining = blocker || !bots ? '' : bots === 1 ? ' 1 bot will join.' : ` ${bots} bots will join.`
  const shuffle = !blocker && room.seats.length > 1 && teamsAreDrawn(room, map) ? ' Teams are shuffled at launch.' : ''
  // Nobody has to wait for a launch that cannot come. Whoever sits out can do nothing about the sides.
  const fits = room.seats.length >= map.minPlayers && room.seats.length <= map.maxPlayers
  const ready = room.readyUp.includes(selfId), friends = room.seats.filter(id => id !== selfId), others = friends.filter(id => room.readyUp.includes(id)).length
  const hosts = alone && seated ? 'Ready to launch alone, without bots.' : (seated ? 'Ready to launch.' : watching ? 'Ready to launch. You will watch.' : 'Ready to launch without you.') +
    (!others ? '' : others === friends.length ? ' Everyone is ready.' : ` ${others} of ${friends.length} friends ${others === 1 ? 'is' : 'are'} ready.`)
  const status = coming && online ? startText(room, selfId) : blocker && (isHost || seated || asked || room.visiting || !open || !fits) ? blocker
    : (isHost ? hosts : seated ? `${ready ? 'You are ready. ' : ''}Waiting for ${host?.name} to launch.` : watching ? 'You will watch this round.' : out ? 'You are sitting out.' : full ? 'All places are taken. You are waiting for one.' : 'You are not in this round.') + joining + shuffle
  const missing = fallback(catalog, map, room.modePreference)
  const { id: entry, addedById } = room.queue[0]!, waiting = room.queue.length - 1
  // A press on the old round must not count for its replacement when somebody lets go.
  const launchKey = selectionKey(room, { type: 'launch' }), readyKey = selectionKey(room, { type: 'ready-up', ready })
  const uneven = blocker ? '' : unevenTeams(room, game, map, selfId)
  return (
    <>
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>{isHost ? 'Your party' : `${host?.name}'s party`}</h1>
      {room.note && <Notice text={room.note} mistake={false} />}
      <Columns main={mainOf(room)}
        top={<>
          {room.proposal && <Visit lobby={lobby} state={state} room={room} proposal={room.proposal} />}
          {room.visiting && <Away lobby={lobby} state={state} room={room} visiting={room.visiting} />}
          <Stage lobby={lobby} state={state} room={room} game={game} map={map}>
            {isHost && <Button icon="swap" disabled={!open || coming} onClick={() => setPicking(turn => turn + 1)}>{catalog.games.length > 1 ? 'Change game or map' : 'Change map'}</Button>}
            {isHost && askable(catalog).length > 0 && <Button kind="quiet" disabled={!open} onClick={() => { setTab('match'); setTimeout(showMode) }}>Change mode</Button>}
            {(isHost || addedById === selfId) && <Button key={entry} id="skip" kind="quiet" label={isHost && waiting ? `Skip ${map.name}` : `Remove ${map.name} from the queue`} disabled={!open || coming} onClick={clickOnce(() => lobby.send({ type: 'queue-remove', id: entry }))}>{isHost && waiting ? 'Skip' : 'Remove'}</Button>}
          </Stage>
        </>}
        board={<Board lobby={lobby} state={state} room={room} game={game} map={map} open={open} view={view} setView={setView} />}
        queue={<UpNext lobby={lobby} state={state} room={room} online={online} />}
        side={<>
          <Members lobby={lobby} state={state} room={room} />
          {!state.guest && <Invite lobby={lobby} state={state} />}
        </>}
        setup={<Setup lobby={lobby} state={state} room={room} map={map} isHost={isHost} online={open} tab={tab} setTab={setTab} />} />
    </div></div>
      <footer class="launch">
        <div class="state">
          {paused && (
            <Notice text={pausedAdvice(findGame(catalog, paused)?.name ?? 'a game', !!state.desktop) + (isHost && seated ? ' Launching starts them again.' : '')}>
              {(!isHost || !seated) && <Button onClick={lobby.resume}>Allow games</Button>}
            </Notice>
          )}
          {problem && <Notice text={problem} onClose={lobby.dismiss} />}
          {(!problem || coming || asked && isHost) && <div class="next">{coming && online && due !== null && <Countdown due={due} />}<p id="launch-status" role="status" tabIndex={-1}>{status}{watchHint}</p></div>}
          {/* Beside Launch, so it is in view wherever the page is scrolled. */}
          <p class="missing" role="status">{missing}</p>
          <p class="uneven" role="status">{uneven}</p>
        </div>
        <Ending lobby={lobby} state={state} />
        <div class="row">
          {!state.guest && <Button kind="quiet" icon="party" class="to-invite" onClick={showInvite}>Invite</Button>}
          <Confirm kind="quiet" icon="leave" ask="Leave the party?" onConfirm={lobby.leave}>Leave</Confirm>
          {isHost && !resting && <Confirm icon="stop" ask="End for everyone?" disabled={!online} onConfirm={() => lobby.send({ type: 'return' })}>End match</Confirm>}
          {isHost && coming && <Button id="stop" disabled={!online} onClick={() => lobby.send({ type: 'auto-next', enabled: false })}>Stop</Button>}
          {!isHost && seated && open && <Button key={`${ready} ${readyKey}`} id="ready" kind={ready ? 'plain' : 'primary'} icon={ready ? undefined : 'check'} disabled={!ready && !!paused} onClick={clickOnce(() => lobby.readyUp(!ready, readyKey))}>{ready ? 'Not ready' : 'Ready'}</Button>}
          <PlaceAction lobby={lobby} room={room} map={map} selfId={selfId} online={online} />
          {game.spectators && !seated && !resting && <Button kind="primary" icon="watch" disabled={!online} onClick={clickOnce(() => lobby.send({ type: 'spectate', spectating: true }))}>Watch</Button>}
          {isHost && asked && <Button id="cancel-visit" disabled={!online} onClick={clickOnce(() => lobby.send({ type: 'cancel-proposal', id: asked.id }))}>Cancel visit</Button>}
          {isHost && resting && (
            <Button key={launchKey} id="launch" kind="primary" icon="play" disabled={!!blocker} onClick={clickOnce(() => lobby.launch(launchKey))}>
              {coming ? 'Launch now' : sameSetup(room) ? 'Rematch' : 'Launch'}
            </Button>
          )}
        </div>
      </footer>
      {picking > 0 && isHost && <MapPicker key={picking} catalog={catalog} included={!!state.desktop} current={room} party={room.players.length} online={open} onClose={() => setPicking(turn => turn === picking ? 0 : turn)}
        onPick={({ gameId, mapId, instead }) => lobby.send({ type: 'select', gameId, mapId, expected: instead })} />}
    </>
  )
}

/** Only the leader can bring the party back from a server. */
const awaited = (room: Room) => `Waiting for ${room.players.find(({ id }) => id === room.hostId)?.name} to bring the party back from the server.`

/** What is there to read when one of these buttons is gone. */
const beside: Record<string, string> = { launch: '#launch-status', ready: '#launch-status', stop: '#launch-status', 'cancel-visit': '#launch-status', 'cancel-proposal': '#launch-status', skip: '.stage h2' }

/** A button for one round leaves with it. The keyboard goes to the same button for the next round, and after Stop to the words, where a second press starts nothing. Once a round starts App begins at the top. */
function useFocusAcrossRounds(resting: boolean) {
  const from = document.activeElement, words = from && beside[from.id]
  useLayoutEffect(() => {
    if (!resting || !words || from.isConnected && !from.matches(':disabled')) return
    follow(document.querySelector<HTMLElement>(`#${from.id}:not(:disabled)`) ?? document.querySelector<HTMLElement>(words) ?? document.querySelector('h1'))
  })
}

type Shown = { lobby: Lobby; state: State; room: SelectedRoom; game: Game; map: GameMap }

/** After a round on the same map its scores matter more than what the map looks like. */
export function mainOf({ result, gameId, mapId, modeId }: SelectedRoom): string {
  const last = result?.match
  return last?.gameId === gameId && last.mapId === mapId && last.modeId === modeId ? 'main played' : 'main'
}

/** What is played next or now. The children are what somebody can do about that. */
export function Stage({ lobby, state, room, game, map, children }: Shown & { children?: ComponentChildren }) {
  const { selfId } = state
  // Whoever finished a round of this game knows how to play it.
  const last = room.result?.match
  const caution = last?.gameId === game.id && last.players.some(player => player.id === selfId) ? '' : inputCaution(game)
  // Who wanted this, when it was somebody else than the host, who usually picks.
  const { addedById, addedBy } = room.queue[0]!, waiting = room.queue.length - 1, picker = addedById === room.hostId ? '' : addedById === selfId ? 'you' : addedBy
  return (
    <section class="stage" aria-label="Map">
      <img class="art" src={map.image} alt="" />
      <div>
        <div class="place">
          <p class="tag">{game.name}{picker && `, picked by ${picker}`}</p>
          <h2 tabIndex={-1}>{map.name}</h2>
          <Facts items={[modeName(map, room.modeId), map.format, playerCount(map), waiting ? `${waiting} more after this` : undefined]}>
            {game.inputs?.length && <span><Controls game={game} /></span>}
            {game.platforms?.length && <span><Platforms game={game} /></span>}
          </Facts>
        </div>
        <p class="about">{map.description}</p>
        {caution && <p class="mistake">{caution}</p>}
        <div class="row actions">
          {children}
          <GuideButton lobby={lobby} state={state} game={game} map={map} />
          {!state.desktop && <PartyDownload lobby={lobby} state={state} game={game} map={map} />}
        </div>
      </div>
    </section>
  )
}

export type View = 'result' | 'players'

/** The scores of the last round or the one that runs, and otherwise the places of the next one. */
export function Board({ lobby, state, room, game, map, open, view, setView }: Shown & { open: boolean; view: View; setView: (view: View) => void }) {
  const { catalog, selfId } = state, resting = room.phase === 'lobby'
  const result = resting && view === 'result' ? room.result : null
  // While a round runs the board shows who started it, with the scores so far.
  const running = !resting && room.match && { match: room.match, scores: room.scores, teamScores: room.teamScores, computerPlayers: room.computerPlayers, winner: null }
  const gone = running ? running.match.players.filter(({ id }) => !room.players.some(player => player.id === id)).map(({ id }) => id) : []
  const taking = running ? contenders(running.match.players, running.computerPlayers).length - gone.length : 0
  const title = resting ? 'Players' : room.phase === 'loading' ? 'Getting ready' : 'Playing now'
  return (
    <section class="board" aria-label={result ? 'Last round' : title}>
      <header>
        <div>
          <h2>{result ? verdict(state, result) : title}</h2>
          <span>{result ? playedOn(catalog, result) : running ? `${taking} ${taking === 1 ? 'player' : 'players'}` : `${room.seats.length} of ${seatsOn(room, map)}`}</span>
        </div>
        {resting && room.result && <Segments name="view" legend="Show" value={view} onChange={setView}
          options={[{ value: 'result', label: 'Last round' }, { value: 'players', label: 'Players' }]} />}
      </header>
      {result ? <LastRound lobby={lobby} state={state} room={room} result={result} />
        : running ? <Results state={state} result={running} gone={gone} />
        : <Places lobby={lobby} room={room} game={game} map={map} selfId={selfId} open={open} />}
    </section>
  )
}

export const lost = 'Connection lost. Your place is kept for a moment.'
const reconnecting = 'Connection lost. Reconnecting to the party.'

function playedOn(catalog: Catalog, { match }: Result): string {
  const map = findMap(catalog, match)
  return map ? [map.name, modeName(map, match.modeId)].filter(Boolean).join(', ') : ''
}

/** The scores everyone came back with, and a way to play that again when something else is next. */
function LastRound({ lobby, state, room, result }: { lobby: Lobby; state: State; room: Room; result: Result }) {
  const { gameId, mapId, id } = result.match, map = findMap(state.catalog, result.match)
  return (
    <>
      <Results state={state} result={result} />
      {state.offer === id && <p class="note">Open History to save future results on this computer.</p>}
      {map && !room.publicServer && !(gameId === room.gameId && mapId === room.mapId) && <div class="row">
        <Button icon="undo" disabled={state.link !== 'online' || room.advanceAt !== undefined || room.queue.length >= queueLimit} onClick={() => lobby.send({ type: 'queue-add', gameId, mapId, position: 'front' })}>Play {map.name} again</Button>
      </div>}
    </>
  )
}

/** A word in time, wherever the party is. */
function Ending({ lobby, state }: { lobby: Lobby; state: State }) {
  const ending = useEnding(state.internet)
  return ending ? <p class="ending">Internet sharing ends at {ending}. <Renew lobby={lobby} /></p> : null
}

/** A party before its first game. Everyone is already here, and the host picks something to start with. */
function Gathering({ lobby, state, room }: { lobby: Lobby; state: State; room: Room }) {
  const { catalog: { games }, selfId, link, problem, profile, kept } = state
  const isHost = room.hostId === selfId, online = link === 'online', size = room.players.length
  const host = room.players.find(player => player.id === room.hostId)
  const played = lastPlayed(state), rank = ({ id }: Game) => (profile.favorites.includes(id) ? 2 : 0) + (played[id] || kept[id] ? 1 : 0)
  // What somebody knows and likes comes first, of what holds this party.
  const fitting = games.filter(game => fitsGroup(game, size))
  const ideas = [...fitting.length ? fitting : games].sort((a, b) => rank(b) - rank(a) || (played[b.id] ?? 0) - (played[a.id] ?? 0)).slice(0, 4)
  return (
    <>
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>{isHost ? 'Your party' : `${host?.name}'s party`}</h1>
      {room.note && <Notice text={room.note} mistake={false} />}
      <div class="columns">
        <div class="main">
          {room.proposal && <Visit lobby={lobby} state={state} room={room} proposal={room.proposal} />}
          {room.visiting && <Away lobby={lobby} state={state} room={room} visiting={room.visiting} />}
          <section class="ideas" aria-labelledby="ideas-title">
            <header>
              <h2 id="ideas-title">What will you play?</h2>
              <Button icon="games" onClick={() => lobby.show('games')}>Browse games</Button>
            </header>
            {ideas.length > 0 && <ul>{ideas.map(game => (
              <li key={game.id}><button type="button" disabled={!online} aria-label={`${game.name}, ${partySizes(game.maps)}`}
                onClick={() => lobby.send({ type: 'queue-add', gameId: game.id, mapId: startMap(game, size)!.id, position: 'front' })}>
                <img src={game.image} alt="" /><b>{game.name}</b><small>{partySizes(game.maps)}</small>
              </button></li>
            ))}</ul>}
            {games.length > 0 && !fitting.length && <p class="note">{unfit(games, size)}</p>}
            {!isHost && <p class="note">Everyone can pick. {host?.name} starts the round.</p>}
          </section>
          {room.result && <section class="board" aria-label="Last round">
            <header><div><h2>{verdict(state, room.result)}</h2><span>{playedOn(state.catalog, room.result)}</span></div></header>
            <LastRound lobby={lobby} state={state} room={room} result={room.result} />
          </section>}
        </div>
        <div class="side">
          <Members lobby={lobby} state={state} room={room} />
          {!state.guest && <Invite lobby={lobby} state={state} />}
        </div>
      </div>
    </div></div>
      <footer class="launch">
        <div class="state">
          {problem ? <Notice text={problem} onClose={lobby.dismiss} /> : <p role="status">{!online ? reconnecting : room.visiting && room.hostId !== state.selfId ? awaited(room) : 'Choose a game to start.'}</p>}
        </div>
        <Ending lobby={lobby} state={state} />
        <div class="row">
          {!state.guest && <Button kind="quiet" icon="party" class="to-invite" onClick={showInvite}>Invite</Button>}
          <Confirm kind="quiet" icon="leave" ask="Leave the party?" onConfirm={lobby.leave}>Leave</Confirm>
        </div>
      </footer>
    </>
  )
}

/** In a narrow window the invitation sits below the players. */
function showInvite() {
  const invite = document.querySelector('.invite')
  const control = invite?.querySelector<HTMLElement>('.copy') ?? invite?.querySelector<HTMLElement>('.switch')
  control?.focus({ preventScroll: true })
  invite?.scrollIntoView({ block: 'start' })
  // In a low window the control can still be below the edge.
  control?.scrollIntoView({ block: 'nearest' })
}

/** The mode is a setting of the party. In a narrow window that sits below the players. */
function showMode() {
  const mode = document.getElementById('party-mode')
  mode?.focus({ preventScroll: true })
  mode?.scrollIntoView({ block: 'center' })
}

const copyKeys = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd+C' : 'Ctrl+C'

function Invite({ lobby, state: { inviteUrl, hosting, sharing, network, internet, created } }: { lobby: Lobby; state: State }) {
  const [copied, setCopied] = useState(false)
  const [refused, setRefused] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const attempt = useRef(0)
  // Another link: nothing said or still under way is about this one.
  useLayoutEffect(() => {
    attempt.current++
    setCopied(false)
    setRefused(false)
  }, [inviteUrl])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2500)
    return () => clearTimeout(timer)
  }, [copied])
  const networks = hosting && sharing?.on && sharing.networks
  const onlyHere = /^http:\/\/(localhost|127\.|\[::1\])/.test(inviteUrl)
  return (
    <section class="invite" aria-label="Invite">
      <header><h2>Invite friends</h2></header>
      {hosting && (
        <div class="setting">
          <div>
            <label for="invite-sharing">Open to your network</label>
            <p>{sharing?.on ? 'Friends on your network can join with this link. Keep it on for their next match.' : 'Turn this on so friends on your network can join and load games.'}</p>
            {sharing?.error && <p class="mistake">{sharing.error}</p>}
          </div>
          <Switch id="invite-sharing" checked={!!sharing?.on} onChange={on => void lobby.share(on)} />
        </div>
      )}
      {networks && (
        <div class="setting">
          <label for="invite-network">Network for link</label>
          <select id="invite-network" class="field" value={networks.some(({ subnet }) => subnet === network) ? network : networks[0]?.subnet}
            onChange={event => lobby.chooseNetwork(event.currentTarget.value)}>
            {networks.map(({ address, name, kind, subnet }) => <option key={subnet} value={subnet}>{`${name}${kinds[kind]}, ${address}`}</option>)}
          </select>
        </div>
      )}
      {inviteUrl && (
        <div class="row">
          <input ref={field} class="field" readOnly value={inviteUrl} aria-label="Invite link" {...selects} />
          <Button icon={copied ? 'check' : 'copy'} class="copy" onClick={async () => {
            const own = ++attempt.current
            const done = await copy(field.current!, () => own === attempt.current)
            if (own !== attempt.current) return
            setCopied(done)
            setRefused(!done)
          }}>
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </div>
      )}
      <p class="note" role="status">{refused && `Link selected. Press ${copyKeys} to copy.`}</p>
      {onlyHere && <p class="note">This link works on this computer only.</p>}
      {!hosting && nearby.test(inviteUrl) && <p class="note">This link works on the same network only.</p>}
      {internet && created && <InternetInvite lobby={lobby} internet={internet} />}
    </section>
  )
}

/** Said beside the name of a network that is not an ordinary one. */
const kinds = { network: '', vpn: ' (VPN or tunnel)', virtual: ' (virtual)' }

/** Addresses that mean nothing outside a home or office. */
const nearby = /^http:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[f[cd]|[^/:]+\.local[:/])/

/** Plain HTTP on a LAN has no clipboard API, so fall back to copying the selected field. */
async function copy(field: HTMLInputElement, current: () => boolean): Promise<boolean> {
  try {
    await (window.gamelobby ? window.gamelobby.copy(field.value) : navigator.clipboard.writeText(field.value))
    return true
  } catch {
    if (!current()) return false
    field.focus()
    field.select()
    return document.execCommand('copy')
  }
}

const tabs = [{ value: 'match', label: 'Match' }, { value: 'you', label: 'You' }] as const
export type Tab = (typeof tabs)[number]['value']

export function Setup({ lobby, state, room, map, isHost, online, tab, setTab }:
  { lobby: Lobby; state: State; room: SelectedRoom; map: GameMap; isHost: boolean; online: boolean; tab: Tab; setTab: (tab: Tab) => void }) {
  const game = findGame(state.catalog, room.gameId)!, entry = room.queue[0]!.id
  const { profile, selfId } = state
  const editable = isHost && online
  // What the others see is what the room holds, not what this device would like.
  const own = room.players.find(player => player.id === selfId)?.settings
  return (
    <section class="setup" aria-label="Setup">
      <Segments name="setup" legend="Setup" value={tab} options={tabs} onChange={setTab} />
      {tab === 'match' ? (
        <>
          <Fields scope="party" title="Every game" fields={partyFields(state.catalog, map).filter(({ id }) => !room.publicServer || id !== 'mode')}
            values={{ mode: room.modePreference ?? '', teams: room.teamPolicy ?? 'default' }}
            onChange={editable ? (id, value) => lobby.send(id === 'mode' ? { type: 'mode', modeId: String(value) || null }
              : { type: 'teams', policy: value as TeamPolicy }) : undefined} />
          <Fields key={[entry, room.mapId, room.modeId].join('/')} scope="map" title={map.name} fields={map.settings} values={room.mapSettings}
            onChange={editable ? (id, value) => lobby.configure('map', id, value, room) : undefined} />
          <Fields key={entry} scope="game" title="Every map" fields={game.settings} values={room.gameSettings} cap={seatCap(game, map)}
            onChange={editable ? (id, value) => lobby.configure('game', id, value, room) : undefined} />
          {!map.settings.length && !game.settings.length && <p class="note">This map has no options.</p>}
        </>
      ) : (
        <>
          {!room.publicServer && <section class="fields" aria-label="Name"><Name lobby={lobby} name={profile.name} /></section>}
          <Fields key={game.id + '/player'} scope="player" {...forOthers} fields={game.playerSettings}
            values={fitSettings(game.playerSettings, own)}
            onChange={online ? (id, value) => lobby.personalize(game.id, id, value) : undefined} />
          <GameControls key={game.id} scope="local" lobby={lobby} state={state} game={game} />
        </>
      )}
    </section>
  )
}
