import type { Lobby, State } from '../lobby'
import { fitSettings, type Theme } from '../profile'
import { DeviceFields, Fields, nameField, Notice, Segments, Switch } from './controls'
import { Downloads } from './downloads'

const themes: readonly { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }
]

export function Name({ lobby, name }: { lobby: Lobby; name: string }) {
  return (
    <div class="setting">
      <div><label for="own-name">Your name</label></div>
      <input id="own-name" defaultValue={name} {...nameField(lobby.renaming)}
        // The Enter that ends a composition belongs to the input method. Safari reports it afterwards, with only this code to tell.
        onKeyDown={event => event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && event.currentTarget.blur()}
        onBlur={event => {
          const next = event.currentTarget.value.trim()
          if (!next || next === name || !lobby.rename(next)) event.currentTarget.value = name
        }} />
    </div>
  )
}

export function Preferences({ lobby, state }: { lobby: Lobby; state: State }) {
  const { profile, catalog, desktop, sharing, problem } = state
  return (
    <div class="scroll"><div class="page narrow">
      <h1 tabIndex={-1}>Settings</h1>
      <p class="lead">Saved on this device. You need no account.</p>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      <section class="fields" aria-label="General">
        <header><h3>General</h3></header>
        <Name lobby={lobby} name={profile.name} />
        <div class="setting">
          <div>Theme</div>
          <Segments name="theme" legend="Theme" value={profile.theme} options={themes} onChange={theme => lobby.remember({ theme })} />
        </div>
        {desktop && (
          <div class="setting">
            <div><label for="fullscreen">Full screen while playing</label><p>F11 switches at any time.</p></div>
            <Switch id="fullscreen" checked={profile.fullscreen} onChange={fullscreen => lobby.remember({ fullscreen })} />
          </div>
        )}
        {desktop && (
          <div class="setting">
            <div>
              <label for="sharing">Open to your network</label>
              <p>Friends on your network can join with a link. If you turn this off, they stay connected but need it back on for the next match.</p>
              {sharing?.error && <p class="mistake">{sharing.error}</p>}
            </div>
            <Switch id="sharing" checked={!!sharing?.on} onChange={on => void lobby.share(on)} />
          </div>
        )}
      </section>
      {catalog.games.map(game => (
        <div key={game.id}>
          <Fields scope={`${game.id}-player`} title={`${game.name}: what others see`} fields={game.playerSettings}
            values={fitSettings(game.playerSettings, profile.games[game.id]?.player)}
            onChange={(id, value) => lobby.personalize(game.id, 'player', id, value)} />
          <DeviceFields scope={`${game.id}-local`} title={`${game.name}: this device`} fields={game.localSettings}
            values={lobby.localSettings(game.id)} raw={state.raw[game.id]}
            onChange={(id, value) => lobby.personalize(game.id, 'local', id, value)} />
        </div>
      ))}
      <Downloads lobby={lobby} state={state} />
      {catalog.revision && <p class="note build">
        {desktop ? `GameLobby ${desktop.version}, build` : 'Build'} {catalog.revision.slice(0, 7)}.{desktop && " A friend's app needs the same build. A browser does not."}
      </p>}
    </div></div>
  )
}
