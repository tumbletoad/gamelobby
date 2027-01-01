import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Player, Team } from '../../sdk/index'
import { seatedPlayers, selectedRoom, type Room, type SelectedRoom, type TeamPolicy } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { fitSettings } from '../profile'
import { askable, company, fallback, findGame, findMap, inputCaution, launchBlocker, modeName, partyFields, pausedAdvice, players as playerCount, seatCap, teamsAreDrawn, unevenTeams, type GameMap } from '../rules'
import { Confirm } from './confirm'
import { GameControls } from './bindings'
import { Button, Facts, Fields, Notice, Segments, selects, Switch } from './controls'
import { PartyDownload } from './downloads'
import { GuideButton } from './guide'
import { InternetInvite, Renew, useEnding } from './internet'
import { MapPicker } from './maps'
import { Name } from './preferences'
import { Results, sameSetup, verdict } from './results'

export function Party({ lobby, state, room }: { lobby: Lobby; state: State; room: Room }) {
  // Counts the times the list of maps opened, and is 0 while it is closed. A browser tells late that a list closed, and by then the next one can be open.
  const [picking, setPicking] = useState(0)
  const [view, setView] = useState<'result' | 'players'>('result')
  const [tab, setTab] = useState<Tab>('match')
  const { catalog, selfId, link, problem, paused } = state
  const ending = useEnding(state.internet)
  if (!selectedRoom(room)) return <Notice text="Waiting for a game." mistake={false} />
  const game = findGame(catalog, room.gameId)
  const map = findMap(catalog, room)
  if (!game || !map) return <Notice text="This party plays something your version does not have. Reload GameLobby." />

  // Whoever finished a round of this game knows how to play it.
  const last = room.result?.match
  const caution = last?.gameId === game.id && last.players.some(player => player.id === selfId) ? '' : inputCaution(game)
  const result = view === 'result' ? room.result : null
  const isHost = room.hostId === selfId
  const host = room.players.find(player => player.id === room.hostId)
  const online = link === 'online'
  const active = room.phase !== 'lobby'
  const editable = online && !active
  const seated = room.seats.includes(selfId)
  const full = room.seats.length >= map.maxPlayers
  const blocker = online ? launchBlocker(room, map) : 'Connection lost. Your place is kept for a moment.'
  const { bots, alone } = company(room, game, map)
  const joining = blocker || !bots ? '' : bots === 1 ? ' 1 bot will join.' : ` ${bots} bots will join.`
  const shuffle = !blocker && room.seats.length > 1 && teamsAreDrawn(room, map) ? ' Teams are shuffled at launch.' : ''
  // Nobody has to wait for a launch that cannot come. Only the host can do something about the rest.
  const fits = room.seats.length >= map.minPlayers && room.seats.length <= map.maxPlayers
  const status = !online ? blocker
    : active ? room.phase === 'loading' ? 'The match is loading.' : 'Match in progress.'
    : !seated && !isHost ? 'You are sitting out this round.' + (full ? ' All seats are taken.' : '')
    : blocker && (isHost || !fits) ? blocker
    : !seated ? 'Ready to launch. You will sit out this round.' + joining + shuffle
    : (isHost ? alone ? 'Ready to launch alone, without bots.' : 'Ready to launch.' : `Waiting for ${host?.name} to launch.`) + joining + shuffle
  const missing = fallback(catalog, map, room.modePreference)
  const lastMap = result && findMap(catalog, result.match)
  const uneven = blocker || active ? '' : unevenTeams(room, game, map, selfId)
  return (
    <>
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>{isHost ? 'Your party' : `${host?.name}'s party`}</h1>
      {room.note && <Notice text={room.note} mistake={false} />}
      <div class="columns">
        <div class={last?.gameId === game.id && last.mapId === map.id && last.modeId === room.modeId ? 'main played' : 'main'}>
          <section class="stage" aria-label="Map">
            <img class="art" src={map.image} alt="" />
            <div>
              <div class="place">
                <p class="tag">{game.name}</p>
                <h2 tabIndex={-1}>{map.name}</h2>
                <Facts items={[modeName(map, room.modeId), map.format, playerCount(map)]} />
              </div>
              <p class="about">{map.description}</p>
              {caution && <p class="mistake">{caution}</p>}
              <div class="row actions">
                {isHost && !active && <Button icon="swap" disabled={!online} onClick={() => setPicking(turn => turn + 1)}>{catalog.games.length > 1 ? 'Change game or map' : 'Change map'}</Button>}
                {isHost && !active && askable(catalog).length > 0 && <Button kind="quiet" disabled={!online} onClick={() => { setTab('match'); setTimeout(showMode) }}>Change mode</Button>}
                {!active && <Button kind={seated ? 'quiet' : 'plain'} disabled={!online || !seated && full}
                  onClick={() => lobby.send({ type: 'seat', seated: !seated })}>{seated ? 'Sit out' : 'Take a seat'}</Button>}
                <GuideButton lobby={lobby} state={state} game={game} map={map} />
                {!state.desktop && <PartyDownload lobby={lobby} state={state} game={game} map={map} />}
              </div>
            </div>
          </section>
          <section class="board" aria-label={result ? 'Last round' : 'Players'}>
            <header>
              <div>
                <h2>{result ? verdict(state, result) : 'Players'}</h2>
                <span>{result ? lastMap && [lastMap.name, modeName(lastMap, result.match.modeId)].filter(Boolean).join(', ') : `${room.seats.length} of ${map.maxPlayers}`}</span>
              </div>
              {room.result && <Segments name="view" legend="Show" value={view} onChange={setView}
                options={[{ value: 'result', label: 'Last round' }, { value: 'players', label: 'Players' }]} />}
            </header>
            {result ? <><Results state={state} result={result} />{state.offer === result.match.id && <p class="note">Open History to save future results on this computer.</p>}</>
              : <Roster lobby={lobby} room={room} map={map} selfId={selfId} online={editable} remote={state.internet?.guests} />}
          </section>
        </div>
        <div class="side">
          {!state.guest && <Invite lobby={lobby} state={state} />}
          <Setup lobby={lobby} state={state} room={room} map={map} isHost={isHost} online={editable} tab={tab} setTab={setTab} />
        </div>
      </div>
    </div></div>
      <footer class="launch">
        <div class="state">
          {paused && (
            <Notice text={pausedAdvice(findGame(catalog, paused)?.name ?? 'a game', !!state.desktop) + (isHost && seated ? ' Launching starts them again.' : '')}>
              {(!isHost || !seated) && <Button onClick={lobby.resume}>Allow games</Button>}
            </Notice>
          )}
          {problem ? <Notice text={problem} onClose={lobby.dismiss} /> : <p role="status">{status}</p>}
          {/* Beside Launch, so it is in view wherever the page is scrolled. */}
          <p class="missing" role="status">{missing}</p>
          <p class="uneven" role="status">{uneven}</p>
        </div>
        {ending && (
          <p class="ending">Internet sharing ends at {ending}. <Renew lobby={lobby} /></p>
        )}
        <div class="row">
          {!state.guest && <Button kind="quiet" icon="party" class="to-invite" onClick={showInvite}>Invite</Button>}
          <Confirm kind="quiet" icon="leave" ask="Leave the party?" onConfirm={lobby.leave}>Leave</Confirm>
          {isHost && active && (
            <Confirm kind="quiet" icon="stop" ask="End for everyone?" disabled={!online} onConfirm={() => lobby.send({ type: 'return' })}>End match</Confirm>
          )}
          {isHost && !active && (
            <Button kind="primary" icon="play" disabled={!!blocker} onClick={lobby.launch}>
              {sameSetup(room) ? 'Rematch' : 'Launch'}
            </Button>
          )}
        </div>
      </footer>
      {picking > 0 && isHost && <MapPicker key={picking} catalog={catalog} included={!!state.desktop} current={room} party={room.players.length} online={online} onClose={() => setPicking(turn => turn === picking ? 0 : turn)}
        onPick={(gameId, mapId) => lobby.send({ type: 'select', gameId, mapId })} />}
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

/** Remote names the friends who came over the internet, as far as this device lets them in. */
type RosterProps = { lobby: Lobby; room: Room; map: GameMap; selfId: string; online: boolean; remote?: string[] }

/** How many rows each team shows. Open places go to the smallest team first and never exceed the map. */
function rows(seated: number[], open: number): number[] {
  const counts = [...seated]
  while (open-- > 0) counts[counts.indexOf(Math.min(...counts))]!++
  return counts
}

function Roster({ lobby, room, map, selfId, online, remote }: RosterProps) {
  const players = seatedPlayers(room)
  const waiting = room.players.filter(player => !room.seats.includes(player.id))
  const own = players.find(player => player.id === selfId)
  // Open seats keep their rows, so a friend who joins never moves a control. Large maps show eight.
  const seats = room.phase === 'lobby' ? Math.max(players.length, Math.min(map.maxPlayers, 8)) : players.length
  const row = (player: Player | undefined, index: number) =>
    <Seat key={player?.id ?? index} player={player} lobby={lobby} room={room} selfId={selfId} online={online} remote={remote} />
  const fill = (seated: Player[], length: number) =>
    Array.from({ length }, (_, index) => row(seated[index], index))
  const bench = waiting.length > 0 && <div class="sides"><div>
    <h3>Sitting out</h3>
    <ul>{waiting.map(row)}</ul>
  </div></div>
  // Nobody chooses a side that is drawn at launch.
  if (!map.teams.length || teamsAreDrawn(room, map)) return <><ul class="sides">{fill(players, seats)}</ul>{bench}</>

  const sides = map.teams.map(team => players.filter(player => player.team === team.id))
  const lengths = rows(sides.map(side => side.length), seats - players.length)
  return (<>
    <div class="sides">
      {map.teams.map((team: Team, index) => (
        <div key={team.id}>
          <h3>
            <i class="swatch" style={{ background: team.color }} /><span>{team.name}</span>
            {own && own.team !== team.id && online && (
              <button type="button" class="reset" aria-label={`Join ${team.name}`}
                onClick={() => lobby.send({ type: 'team', team: team.id })}>Join</button>
            )}
          </h3>
          <ul>{fill(sides[index]!, lengths[index]!)}</ul>
        </div>
      ))}
    </div>
    {bench}
  </>)
}

function Seat({ player, lobby, room, selfId, online, remote }: Omit<RosterProps, 'map'> & { player?: Player }) {
  if (!player) return <li class="open" aria-hidden="true">Open</li>
  const away = room.disconnected.includes(player.id)
  const ping = room.ping[player.id]
  const tags = [player.id === selfId && 'you', player.id === room.hostId && 'host',
    remote?.includes(player.id) && 'internet'].filter(Boolean).join(', ')
  return (
    <li class={player.id === selfId ? 'self' : ''}>
      <span class="name">{player.name}</span>{tags && <span class="tags">{tags}</span>}
      <span class={away ? 'ping mistake' : 'ping'}>{away ? 'Reconnecting' : ping == null ? '' : `${Math.round(ping)} ms`}</span>
      {room.hostId === selfId && player.id !== selfId && online && (
        <Confirm kind="quiet" icon="close" label={`Remove ${player.name}`} ask={`Remove ${player.name}?`}
          onConfirm={() => lobby.send({ type: 'remove', playerId: player.id })} />
      )}
    </li>
  )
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
type Tab = (typeof tabs)[number]['value']

function Setup({ lobby, state, room, map, isHost, online, tab, setTab }:
  { lobby: Lobby; state: State; room: SelectedRoom; map: GameMap; isHost: boolean; online: boolean; tab: Tab; setTab: (tab: Tab) => void }) {
  const game = findGame(state.catalog, room.gameId)!
  const { profile, selfId } = state
  const editable = isHost && online
  // What the others see is what the room holds, not what this device would like.
  const own = room.players.find(player => player.id === selfId)?.settings
  return (
    <section class="setup" aria-label="Setup">
      <Segments name="setup" legend="Setup" value={tab} options={tabs} onChange={setTab} />
      {tab === 'match' ? (
        <>
          <Fields scope="party" title="Every game" fields={partyFields(state.catalog, map)}
            values={{ mode: room.modePreference ?? '', teams: room.teamPolicy ?? 'default' }}
            onChange={editable ? (id, value) => lobby.send(id === 'mode' ? { type: 'mode', modeId: String(value) || null }
              : { type: 'teams', policy: value as TeamPolicy }) : undefined} />
          <Fields key={[room.gameId, room.mapId, room.modeId].join('/')} scope="map" title={map.name} fields={map.settings} values={room.mapSettings}
            onChange={editable ? (id, value) => lobby.configure('map', id, value, room) : undefined} />
          <Fields key={game.id} scope="game" title="Every map" fields={game.settings} values={room.gameSettings} cap={seatCap(game, map)}
            onChange={editable ? (id, value) => lobby.configure('game', id, value, room) : undefined} />
          {!map.settings.length && !game.settings.length && <p class="note">This map has no options.</p>}
        </>
      ) : (
        <>
          <section class="fields" aria-label="Name"><Name lobby={lobby} name={profile.name} /></section>
          <Fields key={game.id + '/player'} scope="player" title="What others see" fields={game.playerSettings}
            values={fitSettings(game.playerSettings, own)}
            onChange={online ? (id, value) => lobby.personalize(game.id, id, value) : undefined} />
          <GameControls key={game.id} scope="local" lobby={lobby} state={state} game={game} />
        </>
      )}
    </section>
  )
}
