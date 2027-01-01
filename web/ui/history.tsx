import type { Lobby, State } from '../lobby'
import type { Round } from '../rounds'
import { statText } from '../rules'
import { Confirm } from './confirm'
import { Notice, Switch } from './controls'

const words: Record<Round['outcome'], string> = { won: 'Won', lost: 'Lost', draw: 'Draw', practice: 'Practice' }
const when = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

export function History({ lobby, state: { rounds, recording, cleared, desktop, problem } }: { lobby: Lobby; state: State }) {
  return (
    <div class="scroll"><div class="page narrow">
      <h1 tabIndex={-1}>History</h1>
      <p class="lead">Your last 50 finished rounds, kept only {desktop ? 'on this computer' : 'in this browser'}.</p>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      <section class="fields" aria-label="Recording">
        <div class="setting">
          <div>
            <label for="record">Keep a history</label>
            <p>Game, map, mode, date and your own result. Never who you played with.</p>
          </div>
          <Switch id="record" checked={recording} onChange={lobby.keepHistory} />
        </div>
        {desktop && !rounds.length && (
          <div class="setting">
            <div>
              <div>Data from earlier versions</div>
              <p>Clears results that earlier versions may have left in this app, and any of their settings it hasn't imported yet.</p>
            </div>
            <Confirm kind="quiet" ask="Clear old data?" onConfirm={lobby.clearRounds}>Clear old data</Confirm>
          </div>
        )}
      </section>
      <p class="note" role="status">{desktop && cleared && 'History and old data are cleared.'}</p>
      {rounds.length ? (
        <section class="fields" aria-label="Rounds">
          <header>
            <h2>Rounds</h2>
            <Confirm kind="quiet" ask="Clear all?" onConfirm={lobby.clearRounds}>Clear history</Confirm>
          </header>
          {desktop && <p class="note">Clearing also removes any settings from earlier versions that the app hasn't imported yet.</p>}
          <ul class="rounds">
            {rounds.map(round => (
              <li key={round.at}>
                <b class={round.outcome}>{words[round.outcome]}</b>
                <div>
                  <span>{round.map}</span><small>{round.mode && `${round.mode}, `}{round.game}</small>
                  {round.stats.length > 0 && <p>{round.stats.map(({ label, value, format }) => `${label} ${statText(value, format)}`).join(', ')}</p>}
                </div>
                <time dateTime={new Date(round.at).toISOString()}>{when.format(round.at)}</time>
                <span class="score"><small>Score</small> {round.score}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : <p class="note empty">{recording ? 'Finish a round and it appears here.' : 'Nothing is recorded while this is off.'}</p>}
    </div></div>
  )
}
