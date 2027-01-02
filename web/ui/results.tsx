import { useLayoutEffect, useRef } from 'preact/hooks'
import { statColumns, type Settings } from '../../sdk/catalog'
import type { Result, Room } from '../../shared/protocol'
import type { State } from '../lobby'
import { contenders, findGame, findMap, statText, type Contender } from '../rules'

const same = (a: Settings, b: Settings) => Object.keys(a).every(id => a[id] === b[id])

/** Launching again would repeat the round everyone just finished. */
export function sameSetup({ result, gameId, mapId, modeId, gameSettings, mapSettings }: Room): boolean {
  const last = result?.match
  return !!last && last.gameId === gameId && last.mapId === mapId && last.modeId === modeId &&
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

/** The scores of a round. Those who left it while it runs keep theirs. */
export function Results({ state, result: { match, scores, teamScores, stats, computerPlayers }, gone = [] }: { state: State; result: Result; gone?: string[] }) {
  const game = findGame(state.catalog, match.gameId)
  const map = findMap(state.catalog, match)
  const teams = map?.teams ?? []
  const columns = stats && game && map ? statColumns(game, map) : []
  const ranked = contenders(match.players, computerPlayers).sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0))
  // Only the page knows whether these columns fit. If not, each player's numbers move below the name.
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = box.current!
    const fit = () => {
      node.classList.remove('stacked')
      node.classList.toggle('stacked', node.scrollWidth > node.clientWidth)
    }
    fit()
    // The table itself grows when a translation or a font changes its words. The next frame, or its own change would call it again.
    let frame = 0
    const watch = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit) })
    watch.observe(node)
    watch.observe(node.firstElementChild!)
    return () => { cancelAnimationFrame(frame); watch.disconnect() }
  }, [match.id])
  // A changed layout costs a table its meaning in some browsers, so the roles are written out.
  const row = (player: Contender) => (
    <tr role="row" key={player.id} class={player.id === state.selfId ? 'self' : ''}>
      <th role="rowheader" scope="row" title={player.name}><div><span>{player.name}</span>{player.bot && <small> bot</small>}{gone.includes(player.id) && <small> left</small>}</div></th>
      {columns.map(({ id, label, format }) => {
        const value = stats?.[player.id]?.[id]
        return <td role="cell" key={id} data-label={label}>{value === undefined
          ? <><span aria-hidden="true">–</span><span class="heard">Not reported</span></> : statText(value, format)}</td>
      })}
      <td role="cell"><b>{scores[player.id] ?? 0}</b></td>
    </tr>
  )
  return (
    <div class="scores" ref={box}>
      <table role="table" aria-label="Scores">
        <thead role="rowgroup"><tr role="row">
          {[{ id: ' player', label: 'Player' }, ...columns, { id: ' score', label: 'Score' }].map(({ id, label }) => <th role="columnheader" scope="col" key={id}>{label}</th>)}
        </tr></thead>
        {teams.length ? teams.map(team => (
          <tbody role="rowgroup" key={team.id}>
            <tr role="row" class="team">
              <th role="rowheader" scope="rowgroup" title={team.name}><i class="swatch" style={{ background: team.color }} />{team.name}</th>
              {/* A label needs the room of the empty cells. The narrow layout is no table to a browser, so the width is written out as well. */}
              {map?.teamScoreLabel
                ? <td role="cell" colSpan={columns.length + 1} aria-colspan={columns.length + 1}><small>{map.teamScoreLabel} </small><b>{teamScores[team.id] ?? 0}</b></td>
                : <>{columns.map(column => <td role="cell" key={column.id} />)}<td role="cell"><b>{teamScores[team.id] ?? 0}</b></td></>}
            </tr>
            {ranked.filter(player => player.team === team.id).map(row)}
          </tbody>
        )) : <tbody role="rowgroup">{ranked.map(row)}</tbody>}
      </table>
    </div>
  )
}
