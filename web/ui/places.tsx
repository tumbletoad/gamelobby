import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Game, Player, Team } from '../../sdk/index'
import { seatedPlayers, selectionKey, type SelectedRoom } from '../../shared/protocol'
import type { Lobby } from '../lobby'
import { company, teamsAreDrawn, type GameMap } from '../rules'
import { Button, clickOnce, follow } from './controls'
import { Avatar, BotMark } from './members'

/** An open server offers the places that every map of its rotation has. */
export const seatsOn = ({ publicServer }: SelectedRoom, map: GameMap) => publicServer?.places ?? map.maxPlayers

/** Whether somebody came to an open server only to watch. Its host gives them no place. */
export const onlyWatches = ({ publicServer }: SelectedRoom, id: string) => !!publicServer?.watchOnly.includes(id)

/** When somebody can reserve a place, watching this round is the secondary action. */
export function canReserve(room: SelectedRoom, id: string) {
  const server = room.publicServer
  return !!server && room.phase !== 'lobby' && room.sittingOut.includes(id) && !onlyWatches(room, id)
    && !room.spectators.includes(id) && room.seats.length + server.waiting.length < server.places
}

type Shared = { lobby: Lobby; room: SelectedRoom; map: GameMap; selfId: string; open: boolean }

/** How many rows each team shows. Open places go to the smallest team first and never exceed the map. */
function rows(seated: number[], open: number): number[] {
  const counts = [...seated]
  while (open-- > 0) counts[counts.indexOf(Math.min(...counts))]!++
  return counts
}

/** The teams somebody can choose between. With one side, or a draw at launch, there is nothing to choose. */
const sidesOf = (room: SelectedRoom, map: GameMap) => map.teams.length < 2 || teamsAreDrawn(room, map) ? [] : map.teams

/** The places of the next round. Open is false while nobody can change them. */
export function Places({ game, ...shared }: Shared & { game: Game }) {
  const { lobby, room, map, selfId, open } = shared
  const players = seatedPlayers(room), teams = sidesOf(room, map)
  const own = players.find(player => player.id === selfId)
  const watching = room.players.filter(player => room.spectators.includes(player.id))
  const aside = room.players.filter(player => !room.seats.includes(player.id) && !watching.includes(player)), sitting = (player: Player) => room.sittingOut.includes(player.id)
  const { sides } = company(room, game, map)
  const most = seatsOn(room, map), free = most - players.length
  // Open places keep their rows, so a friend who joins never moves a control. Large maps show eight, and one more for every team.
  const length = Math.min(most, Math.max(8, players.length + Math.max(1, teams.length)))
  const box = useRef<HTMLDivElement>(null)
  useFocusFollows(box, selfId)

  /** Somebody with a place only switches, so a switch that comes late never takes a place they just gave up. */
  const join = (team?: Team) => team && own ? lobby.send({ type: 'team', team: team.id }) : lobby.send({ type: 'seat', seated: true, ...team && { team: team.id } })
  /** The rows of one side. Without teams everyone is on the same one. */
  const list = (seated: Player[], length: number, bots: number, team?: Team) => {
    const joins = open && !onlyWatches(room, selfId) && (own ? !!team && own.team !== team.id : free > 0)
    const label = team ? `Join ${team.name}` : 'Take a place'
    return (
      <ul>
        {seated.map(player => <Place key={player.id} {...shared} player={player} shown={!!room.publicServer && !!game.spectators} />)}
        {Array.from({ length: length - seated.length }, (_, index) => {
          const bot = index < bots
          const words = <>{bot ? <BotMark /> : <span class="avatar open" aria-hidden="true" />}<span>{bot ? 'Bot' : 'Open'}</span></>
          // Every open place takes a click. One of them is enough for the keyboard and a screen reader.
          return joins ? (
            <li key={index} class={bot ? 'open bot' : 'open'} aria-hidden={index > 0}>
              <button type="button" aria-label={label} tabIndex={index ? -1 : undefined} onClick={() => join(team)}>{words}<em>{team ? 'Join' : label}</em></button>
            </li>
          ) : <li key={index} class={bot ? 'open bot' : 'open'} aria-hidden="true">{words}</li>
        })}
        {bots > length - seated.length && <li class="open bot" aria-hidden="true"><BotMark /><span>{bots - length + seated.length} more bots</span></li>}
      </ul>
    )
  }
  const sizes = teams.map(team => players.filter(player => player.team === team.id))
  const lengths = rows(sizes.map(side => side.length), length - players.length)
  return (
    <div ref={box}>
      {/* The host can move somebody, and a screen reader hears of it here. */}
      <p class="sr" role="status">{own && teams.length > 0 && `You are in ${teams.find(({ id }) => id === own.team)?.name}.`}</p>
      <div class="sides">
        {teams.length ? teams.map((team, index) => (
          <div key={team.id}>
            <h3>
              <i class="swatch" style={{ background: team.color }} /><span>{team.name}</span>
              {/* A full map has no open place to press, and its players can still change sides. */}
              {open && own && own.team !== team.id && lengths[index] === sizes[index]!.length &&
                <button type="button" class="reset" aria-label={`Join ${team.name}`} onClick={() => join(team)}>Join</button>}
            </h3>
            {list(sizes[index]!, lengths[index]!, Math.max(0, sides[index]! - sizes[index]!.length), team)}
          </div>
        )) : list(players, length, Math.max(0, sides.reduce((sum, size) => sum + size, 0) - players.length))}
      </div>
      {([['Watching', watching], ['Waiting for a place', aside.filter(player => !sitting(player))], ['Here to watch', aside.filter(({ id }) => onlyWatches(room, id))],
        [room.publicServer ? 'Not playing' : 'Sitting out', aside.filter(player => sitting(player) && !onlyWatches(room, player.id))]] as const).map(([name, players]) => players.length > 0 && (
        <div key={name} class="apart">
          <h3>{name}</h3>
          <ul>{players.map(player => <Place key={player.id} {...shared} player={player} out shown={!!game.spectators} />)}</ul>
        </div>
      ))}
    </div>
  )
}

/** A player who changes places takes the control somebody was on along. The keyboard goes with them. */
function useFocusFollows(box: { current: HTMLDivElement | null }, selfId: string) {
  const from = box.current?.contains(document.activeElement) ? document.activeElement : null
  const id = from && (from.closest<HTMLElement>('[data-player]')?.dataset.player ?? selfId)
  useLayoutEffect(() => {
    if (!id || document.activeElement !== document.body) return
    const row = box.current?.querySelector(`[data-player="${CSS.escape(id)}"]`)
    const place = document.getElementById('place')
    if (id === selfId && !from!.id && place) return follow(place)
    follow((from!.id ? row?.querySelector<HTMLElement>('#' + from!.id) : row?.querySelector<HTMLElement>('button:not(:disabled), select')) ?? place)
  })
}

function Place({ player, out, shown, lobby, room, map, selfId, open }: Shared & { player: Player; out?: boolean; /** Somebody can watch this game. */ shown?: boolean }) {
  const self = player.id === selfId, watching = room.spectators.includes(player.id), teams = sidesOf(room, map)
  const full = out && room.seats.length >= seatsOn(room, map), visits = onlyWatches(room, player.id)
  // A press counts for the game and the map it began on, and the second click of a double click for nothing.
  const entry = room.queue[0]?.id
  function move(to: string) {
    const playerId = player.id, team = to.startsWith('team:') ? to.slice(5) : undefined
    lobby.send(team && !out ? { type: 'team', team, playerId } : { type: 'seat', seated: to !== '', playerId, ...team && { team } })
  }
  return (
    <li class={self ? 'self' : ''} data-player={player.id}>
      <Avatar id={player.id} name={player.name} tone={!out && room.readyUp.includes(player.id) ? 'ready' : undefined} />
      <span class="name" title={player.name}>{player.name}</span>{self && <span class="tags">you</span>}
      {open && self && !out && !room.publicServer && <Button key="out" kind="quiet" onClick={clickOnce(() => lobby.send({ type: 'seat', seated: false }))}>Sit out</Button>}
      {open && self && shown && <Button key={`${watching} ${entry}`} kind="quiet" id="watch" onClick={clickOnce(() => lobby.send({ type: 'spectate', spectating: !watching, expected: entry }))}>{watching ? 'Stop watching' : 'Watch'}</Button>}
      {open && !self && !full && !watching && !visits && room.hostId === selfId && (out || !room.publicServer || teams.length > 0) && (
        <label class="move" title={`Move ${player.name}`}>
          <span aria-hidden="true">Move</span>
          <select aria-label={`Move ${player.name}`} value={out ? '' : player.team && teams.length ? 'team:' + player.team : 'in'} onChange={event => move(event.currentTarget.value)}>
            {teams.length ? teams.map(({ id, name }) => <option key={id} value={'team:' + id}>{name}</option>) : <option value="in">In this round</option>}
            {(out || !room.publicServer) && <option value="">Not in this round</option>}
          </select>
        </label>
      )}
    </li>
  )
}

/** What somebody without a place can do about it. It stands beside Launch, so it is in view next to a result too. */
export function PlaceAction({ lobby, room, map, selfId, online }: { lobby: Lobby; room: SelectedRoom; map: GameMap; selfId: string; online: boolean }) {
  const seated = room.seats.includes(selfId), out = room.sittingOut.includes(selfId), free = room.seats.length < seatsOn(room, map)
  const here = !!document.activeElement?.matches('#place')
  // A place takes the button along. The keyboard goes to what comes next.
  useLayoutEffect(() => {
    if (here && document.activeElement === document.body) follow(document.querySelector<HTMLElement>('#place:not(:disabled), #ready:not(:disabled), .launch .primary:not(:disabled)') ?? document.querySelector('h1'))
  })
  if (seated || onlyWatches(room, selfId)) return null
  // Each of these has a button of its own for each map, so a press that began on one never counts for the next.
  const expected = selectionKey(room, { type: 'seat', seated: !seated })
  const act = (kind: 'plain' | 'primary', seated: boolean, words: string, wait?: true) => <Button key={`${words} ${expected}`} id="place" kind={kind} disabled={!online} onClick={clickOnce(() => lobby.send({ type: 'seat', seated, wait, expected }))}>{words}</Button>
  if (room.phase === 'lobby' && free) return act(room.hostId === selfId ? 'plain' : 'primary', true, 'Join round')
  if (room.spectators.includes(selfId)) return null
  if (room.publicServer) return canReserve(room, selfId) ? act('primary', true, 'Join next round', true) : null
  return out ? act('plain', true, 'Wait for a place', true) : act('plain', false, 'Sit out')
}
