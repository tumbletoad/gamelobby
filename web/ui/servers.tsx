import { useState } from 'preact/hooks'
import type { Catalog } from '../../sdk/index'
import { serverName, type ServerListing } from '../../shared/directory'
import { validName } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { findGame, findMap, modeName, partySize } from '../rules'
import { anyServer, choose, fitsParty, freePlaces, gameModes, type ServerFilters } from '../servers'
import { Button, follow, Notice } from './controls'
import { Icon } from './icons'
import { Return } from './shell'
import { useName } from './start'

const own = 'You can still play with friends.'
const troubles = {
  unreachable: `The server list does not answer. ${own}`,
  invalid: `The server list gave an answer that GameLobby cannot read. ${own}`,
  incompatible: `The server list is for another version of GameLobby. ${own}`,
  busy: 'The server list is busy. Try again in a moment.'
}
/** Return the keyboard to the list after leaving a game page or clearing filters. */
export const focusServers = () => queueMicrotask(() => follow(document.getElementById('servers-title')))
const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`

/** Open servers of one game, for a player alone or for a whole party. */
export function ServerList({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog, room } = state, { gameId, list, looking, problem, filters } = state.servers!
  const party = partySize(room) || 1, game = findGame(catalog, gameId)
  const ask = (patch: Partial<ServerFilters>) => lobby.filterServers({ ...filters, ...patch })
  const asks = party > 1 && room?.hostId === state.selfId, alone = party === 1 && !room?.publicServer
  const { entry, named } = useName(lobby, state), [nameless] = useState(!validName(state.profile.name.trim()))
  const shown = choose(list ?? [], filters, party), modes = game ? gameModes(game) : []
  return (
    <div class="scroll"><div class="page library servers">
      <Return lobby={lobby} state={state} />
      <header class="browse">
        <h1 id="servers-title" tabIndex={-1}>Open servers</h1>
        <p role="status">{looking ? (list ? 'Refreshing servers' : 'Looking for servers') : list && (shown.length === list.length ? count(list.length, 'server') : `${shown.length} of ${count(list.length, 'server')}`)}</p>
        <Button icon="refresh" disabled={looking} keepFocus onClick={() => void lobby.findServers(gameId)}>Refresh</Button>
      </header>
      <div class="wishes" role="group" aria-label="Filters">
        <label><span>Game</span><select class="field" value={gameId} onChange={event => void lobby.findServers(event.currentTarget.value)}>
          {catalog.games.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        {modes.length > 0 && <label><span>Mode</span><select class="field" value={filters.modeId} onChange={event => ask({ modeId: event.currentTarget.value })}>
          <option value="">Any</option>
          {modes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>}
        <Wish label={party > 1 ? `Room for your party of ${party}` : 'Has room'} on={filters.room} onChange={room => ask({ room })} />
        <Wish label="No password" on={filters.open} onChange={open => ask({ open })} />
        <Wish label="No account needed" on={filters.anyone} onChange={anyone => ask({ anyone })} />
      </div>
      {state.problem && <Notice text={state.problem} onClose={lobby.dismiss} />}
      {alone && nameless && entry}
      {problem && <Notice text={list?.length ? 'Showing the previous list. Places may have changed. ' + troubles[problem] : troubles[problem]} />}
      {shown.length ? <div class={asks || alone ? 'list asks' : 'list'}><ul>{shown.map(server => <Row key={server.id} lobby={lobby} server={server} state={state} party={party} asks={asks} join={alone ? choice => named(() => lobby.visit(server, choice)) : undefined} />)}</ul></div>
        : list && !looking && (!problem || list.length > 0) && (
          <div class="empty">
            <Icon name="servers" />
            <h2>{list.length ? 'No server fits all of this' : `Nobody runs an open server for ${game?.name ?? 'this game'} now`}</h2>
            {list.length ? <Button onClick={() => { lobby.filterServers(anyServer); focusServers() }}>Show all servers</Button>
              : <Button onClick={() => lobby.show('games')}>Browse games</Button>}
          </div>
        )}
    </div></div>
  )
}

const Wish = ({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) =>
  <label class="check"><input type="checkbox" checked={on} onChange={event => onChange(event.currentTarget.checked)} /><span>{label}</span></label>

function Row({ lobby, server, state, party, asks, join }: { lobby: Lobby; server: ServerListing; state: State; party: number; asks: boolean; join?: (choice: 'play' | 'watch') => void }) {
  const { catalog, room, link, going } = state, free = freePlaces(server) > 0, watchable = server.space > 0 && !!findGame(catalog, server.gameId)?.spectators
  if (!findMap(catalog, server)) return null
  // Some can watch or stay behind, so a server too small for everyone is still worth asking about.
  const some = free || watchable
  return (
    <li class={fitsParty(server, party) ? 'server' : 'server full'}>
      <div class="line">
        <ServerFacts server={server} catalog={catalog} party={party} />
        {asks && some && <Button label={`Ask party to visit ${serverName(server.id)}`} disabled={link !== 'online' || !!room?.proposal || !!room?.visiting} onClick={() => lobby.propose(server)}>Ask party</Button>}
        {join && some && <Button label={`${free ? 'Join' : 'Watch'} ${serverName(server.id)}`} disabled={!!going || !!room?.proposal} onClick={() => join(free ? 'play' : 'watch')}>{free ? 'Join' : 'Watch'}</Button>}
      </div>
    </li>
  )
}

/** Everything a server says about itself, and whether the party fits when that is still a question. Nobody counts its players for a party that is already there.
 *  The list is about one game. Anywhere else `named` says which one. */
export function ServerFacts({ server, catalog, party = 1, past, named }: { server: ServerListing; catalog: Catalog; party?: number; past?: boolean; named?: boolean }) {
  const map = findMap(catalog, server)
  if (!map) return null
  const { players, places, spectators, password, accountsOnly } = server
  const free = freePlaces(server)
  return (
    <>
      <img src={map.image} alt="" loading="lazy" />
      <div class="title">
        <h3>{map.name}</h3>
        <p>{named && <span>{findGame(catalog, server.gameId)?.name}</span>}<span>{modeName(map, server.modeId) ?? map.format}</span><span>{server.name}</span></p>
      </div>
      <div class="needs">
        {password && <span><Icon name="lock" />Password</span>}
        {accountsOnly && <span><Icon name="account" />Account</span>}
      </div>
      {!past && <div class="places">
        <p><b>{players} of {places}</b> players{spectators > 0 && `, ${spectators} watching`}</p>
        <progress value={players} max={places} aria-hidden="true" />
      </div>}
      {!past && <p class="free">{!free ? 'Full' : fitsParty(server, party) ? `${free} free` : `${free} free, party of ${party}`}</p>}
    </>
  )
}
