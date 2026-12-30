import type { Player, Settings } from '../../sdk/index'
import type { Result, Room } from '../../shared/protocol'
import type { State } from '../lobby'
import { findGame, findMap } from '../rules'

const same = (a: Settings, b: Settings) => Object.keys(a).every(id => a[id] === b[id])

/** Launching again would repeat the round everyone just finished. */
export function sameSetup({ result, gameId, mapId, gameSettings, mapSettings }: Room): boolean {
  const last = result?.match
  return !!last && last.gameId === gameId && last.mapId === mapId &&
    same(last.gameSettings, gameSettings) && same(last.mapSettings, mapSettings)
}

export function verdict({ catalog, selfId }: State, { match, winner }: Result): string {
  if (winner === null) return 'Draw'
  if (winner === selfId) return 'You win'
  const name = findMap(catalog, match)?.teams.find(team => team.id === winner)?.name ??
    match.players.find(player => player.id === winner)?.name
  return name ? `${name} wins` : 'Round over'
}

export function Results({ state, result: { match, scores, teamScores, stats } }: { state: State; result: Result }) {
  const teams = findMap(state.catalog, match)?.teams ?? []
  const columns = stats ? findGame(state.catalog, match.gameId)?.stats ?? [] : []
  const ranked = [...match.players].sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0))
  const row = (player: Player) => (
    <tr key={player.id} class={player.id === state.selfId ? 'self' : ''}>
      <th scope="row" title={player.name}>{player.name}</th>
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
