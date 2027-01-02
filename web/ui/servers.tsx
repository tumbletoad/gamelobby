import type { ServerListing } from '../../shared/directory'
import type { Lobby, State } from '../lobby'
import { findGame, findMap, modeName, partySize } from '../rules'
import { anyServer, choose, fitsParty, freePlaces, gameModes, type ServerFilters } from '../servers'
import { Button, Notice } from './controls'
import { Icon } from './icons'

const own = 'You can still play with friends.'
const troubles = {
  unreachable: `The server list does not answer. ${own}`,
  invalid: `The server list gave an answer that GameLobby cannot read. ${own}`,
  incompatible: `The server list is for another version of GameLobby. ${own}`,
  busy: 'The server list is busy. Try again in a moment.'
}
const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`

/** Open servers of one game, for a player alone or for a whole party. */
export function ServerList({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog, room } = state, { gameId, list, looking, problem, filters } = state.servers!
  const party = partySize(room) || 1, game = findGame(catalog, gameId)
  const ask = (patch: Partial<ServerFilters>) => lobby.filterServers({ ...filters, ...patch })
  const shown = choose(list ?? [], filters, party), modes = game ? gameModes(game) : []
  return (
    <div class="scroll"><div class="page library servers">
      <header class="browse">
        <h1 tabIndex={-1}>Servers</h1>
        <p role="status">{looking && !list ? 'Looking for servers' : list && (shown.length === list.length ? count(list.length, 'server') : `${shown.length} of ${count(list.length, 'server')}`)}</p>
        <Button icon="refresh" disabled={looking} onClick={() => void lobby.findServers(gameId)}>Refresh</Button>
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
      {problem && <Notice text={list?.length ? 'Showing the previous list. Places may have changed. ' + troubles[problem] : troubles[problem]} />}
      {shown.length ? <div class="list"><ul>{shown.map(server => <Row key={server.id} server={server} state={state} party={party} />)}</ul></div>
        : list && !looking && (!problem || list.length > 0) && (
          <div class="empty">
            <Icon name="servers" />
            <h2>{list.length ? 'No server fits all of this' : `Nobody runs an open server for ${game?.name ?? 'this game'} now`}</h2>
            {list.length ? <Button onClick={() => lobby.filterServers(anyServer)}>Show all servers</Button>
              : <Button onClick={() => lobby.show('games')}>Browse games</Button>}
          </div>
        )}
    </div></div>
  )
}

const Wish = ({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) =>
  <label class="check"><input type="checkbox" checked={on} onChange={event => onChange(event.currentTarget.checked)} /><span>{label}</span></label>

function Row({ server, state: { catalog }, party }: { server: ServerListing; state: State; party: number }) {
  const map = findMap(catalog, server)
  if (!map) return null
  const { players, places, spectators, password, accountsOnly } = server
  const free = freePlaces(server), fits = fitsParty(server, party)
  return (
    <li class={fits ? 'server' : 'server full'}>
      <img src={map.image} alt="" loading="lazy" />
      <div class="title">
        <h3>{map.name}</h3>
        <p><span>{modeName(map, server.modeId) ?? map.format}</span><span>{server.name}</span></p>
      </div>
      <div class="needs">
        {password && <span><Icon name="lock" />Password</span>}
        {accountsOnly && <span><Icon name="account" />Account</span>}
      </div>
      <div class="places">
        <p><b>{players} of {places}</b> players{spectators > 0 && `, ${spectators} watching`}</p>
        <progress value={players} max={places} aria-hidden="true" />
      </div>
      <p class="free">{!free ? 'Full' : fits ? `${free} free` : `${free} free, you are ${party}`}</p>
    </li>
  )
}
