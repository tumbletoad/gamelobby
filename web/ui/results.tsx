import { statColumns, type Settings } from '../../sdk/catalog'
import type { Result, Room } from '../../shared/protocol'
import type { State } from '../lobby'
import { contenders, findGame, findMap, type Contender } from '../rules'

const same = (a: Settings, b: Settings) => Object.keys(a).every(id => a[id] === b[id])

/** Launching again would repeat the round everyone just finished. */
export function sameSetup({ result, gameId, mapId, gameSettings, mapSettings }: Room): boolean {
  const last = result?.match
  return !!last && last.gameId === gameId && last.mapId === mapId &&
    same(last.gameSettings, gameSettings) && same(last.mapSettings, mapSettings)
}

export function verdict({ catalog, selfId }: State, { match, winner, computerPlayers, practice }: Result): string {
  if (practice) return 'Practice'
  if (winner === null) return 'Draw'
  if (winner === selfId) return 'You win'
  const team = findMap(catalog, match)?.teams.find(({ id }) => id === winner)
  const player = contenders(match.players, computerPlayers).find(({ id }) => id === winner)
  if (player?.bot) return `${player.name} (bot) wins`
  const name = team?.name ?? player?.name
  return name ? `${name} wins` : 'Round over'
}

export function Results({ state, result: { match, scores, teamScores, stats, computerPlayers } }: { state: State; result: Result }) {
  const game = findGame(state.catalog, match.gameId)
  const map = findMap(state.catalog, match)
  const teams = map?.teams ?? []
  const columns = stats && game && map ? statColumns(game, map) : []
  const ranked = contenders(match.players, computerPlayers).sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0))
  const row = (player: Contender) => (
    <tr key={player.id} class={player.id === state.selfId ? 'self' : ''}>
      <th scope="row" title={player.name}><div><span>{player.name}</span>{player.bot && <small> bot</small>}</div></th>
      {columns.map(column => <td key={column.id}>{stats?.[player.id]?.[column.id] ?? 0}</td>)}
      <td><b>{scores[player.id] ?? 0}</b></td>
    </tr>
  )
  return (
    <div class="scores" role="region" aria-label="Scores" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">Player</th>{columns.map(column => <th scope="col" key={column.id}>{column.label}</th>)}<th scope="col">Score</th></tr></thead>
        {teams.length ? teams.map(team => (
          <tbody key={team.id}>
            <tr class="team">
              <th scope="rowgroup" title={team.name}><i class="swatch" style={{ background: team.color }} />{team.name}</th>
              {columns.map(column => <td key={column.id} />)}
              <td><b>{teamScores[team.id] ?? 0}</b></td>
            </tr>
            {ranked.filter(player => player.team === team.id).map(row)}
          </tbody>
        )) : <tbody>{ranked.map(row)}</tbody>}
      </table>
    </div>
  )
}
