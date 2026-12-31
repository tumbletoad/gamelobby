import type { Lobby, State } from '../lobby'
import type { Round } from '../rounds'
import { statText } from '../rules'
import { Confirm } from './confirm'
import { Notice, Switch } from './controls'

const words: Record<Round['outcome'], string> = { won: 'Won', lost: 'Lost', draw: 'Draw', practice: 'Practice' }
const when = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

export function History({ lobby, state: { rounds, recording, desktop, problem } }: { lobby: Lobby; state: State }) {
  return (
    <div class="scroll"><div class="page narrow">
      <h1 tabIndex={-1}>History</h1>
      <p class="lead">Your last 50 finished rounds, kept only {desktop ? 'on this computer' : 'in this browser'}.</p>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      <section class="fields" aria-label="Recording">
        <div class="setting">
          <div>
            <label for="record">Keep a history</label>
            <p>Game, map, date and your own result. Never who you played with.</p>
          </div>
          <Switch id="record" checked={recording} onChange={lobby.keepHistory} />
        </div>
      </section>
      {rounds.length ? (
        <section class="fields" aria-label="Rounds">
          <header>
            <h2>Rounds</h2>
            <Confirm kind="quiet" ask="Clear all?" onConfirm={lobby.clearRounds}>Clear history</Confirm>
          </header>
          {/* It cannot see whether there are any. */}
          {desktop && <p class="note">Clearing also removes settings from earlier versions that this app has not taken over yet.</p>}
          <ul class="rounds">
            {rounds.map(round => (
              <li key={round.at}>
                <b class={round.outcome}>{words[round.outcome]}</b>
                <div>
                  <span>{round.map}</span><small>{round.game}</small>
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
