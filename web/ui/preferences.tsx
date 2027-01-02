import type { ComponentChildren, JSX } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import type { Lobby, SectionId, State } from '../lobby'
import { fitSettings, type Theme } from '../profile'
import { isControl } from '../bindings'
import { AccountSettings, themes } from './account'
import { ControlSettings, controlPlaces, focusControls } from './bindings'
import { Button, Fields, forDevice, forOthers, nameField, Notice, Segments, Switch } from './controls'
import { Downloads } from './downloads'
import { Icon, type IconName } from './icons'
import { InterfaceSize } from './scale'
import { Return } from './shell'

export function Name({ lobby, name, note }: { lobby: Lobby; name: string; note?: string }) {
  return (
    <div class="setting">
      <div><label for="own-name">Your name</label>{note && <p id="own-name-note">{note}</p>}</div>
      <input id="own-name" aria-describedby={note && 'own-name-note'} defaultValue={name} {...nameField(lobby.renaming)}
        // The Enter that ends a composition belongs to the input method. Safari reports it afterwards, with only this code to tell.
        onKeyDown={event => event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && event.currentTarget.blur()}
        onBlur={event => {
          const next = event.currentTarget.value.trim()
          if (!next || next === name || !lobby.rename(next)) event.currentTarget.value = name
        }} />
    </div>
  )
}

type Shown = { lobby: Lobby; state: State }
/** What a part of Settings can be about, in groups with a title. */
export interface Place { id: string; name: string; /** How many choices of its own the player made there. */ own?: number }
export interface Places { label: string; groups: { title?: string; places: Place[] }[] }

const Card = ({ title, children }: { title: string; children: ComponentChildren }) =>
  <section class="fields" aria-label={title}><header><h3>{title}</h3></header>{children}</section>

function General({ lobby, state: { profile, catalog, room, desktop, sharing } }: Shown) {
  return (
    <div class="panels">
      <Card title="In a party">
        <Name lobby={lobby} name={profile.name} note={room?.publicServer && 'This server keeps showing the name you came with.'} />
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
      </Card>
      <Card title="Display">
        <div class="setting">
          <div><span>Theme</span></div>
          <Segments name="theme" legend="Theme" value={profile.theme as Theme} options={themes} onChange={theme => lobby.remember({ theme })} />
        </div>
        <InterfaceSize lobby={lobby} chosen={profile.scale} />
        {desktop && (
          <div class="setting">
            <div><label for="fullscreen">Full screen while playing</label><p>F11 switches at any time.</p></div>
            <Switch id="fullscreen" checked={profile.fullscreen} onChange={fullscreen => lobby.remember({ fullscreen })} />
          </div>
        )}
      </Card>
      <Card title="About">
        <p class="note">Your settings are saved on this device. You need no account.</p>
        {catalog.revision && <p class="note build">
          {desktop ? `GameLobby ${desktop.version}, build` : 'Build'} {catalog.revision.slice(0, 7)}.{desktop && " A friend's app needs the same build. A browser does not."}
        </p>}
      </Card>
    </div>
  )
}

const kept = (game: Game) => game.localSettings.filter(field => !isControl(field))
const adjustable = (games: Game[]) => games.filter(game => game.playerSettings.length || kept(game).length)

/** What one game lets a player choose, apart from its controls. Who sees it comes first. */
function GameSettings({ lobby, state: { catalog, profile }, place }: Shown & { place: string }) {
  const game = catalog.games.find(({ id }) => id === place)!
  return (
    <section aria-label={game.name}>
      <header class="heading">
        <h2>{game.name}</h2>
        {game.localSettings.some(isControl) && <Button icon="keyboard" label={`Keys and mouse in ${game.name}`} onClick={() => { lobby.turnTo('controls', game.id); focusControls() }}>Keys and mouse</Button>}
      </header>
      <div class="panels">
        <Fields key={game.id + '/player'} scope={`${game.id}-player`} {...forOthers} fields={game.playerSettings}
          values={fitSettings(game.playerSettings, profile.games[game.id]?.player)}
          onChange={(id, value) => lobby.personalize(game.id, id, value)} />
        <Fields key={game.id + '/local'} scope={`${game.id}-local`} {...forDevice} fields={kept(game)}
          values={lobby.localSettings(game.id)} onChange={(id, value) => lobby.setLocal(game.id, { [id]: value })} />
      </div>
    </section>
  )
}

interface Section {
  id: SectionId
  name: string
  icon: IconName
  /** Whether this page has it. */
  has?: (state: State) => boolean
  /** It has a title of its own, where the keyboard goes when a step is over. */
  titled?: true
  /** A part with places shows one of them. Without any it has nothing to say, and stays away. */
  places?: (state: State) => Places
  view: (props: Shown & { place: string }) => JSX.Element | null
}
/** Every part of Settings, in order. A new one is a line here and its view. */
const sections: readonly Section[] = [
  { id: 'general', name: 'General', icon: 'settings', view: General },
  { id: 'account', name: 'Account', icon: 'account', has: ({ account }) => !!account, titled: true,
    view: ({ lobby, state: { account, catalog } }) => <AccountSettings lobby={lobby} view={account!} catalog={catalog} /> },
  { id: 'controls', name: 'Controls and mouse', icon: 'keyboard', places: controlPlaces, view: ControlSettings },
  { id: 'games', name: 'Game settings', icon: 'games', view: GameSettings,
    places: ({ catalog }) => ({ label: 'Settings for', groups: [{ places: adjustable(catalog.games).map(({ id, name }) => ({ id, name })) }] }) },
  { id: 'downloads', name: 'Downloads', icon: 'download', view: Downloads }
]

const placesIn = ({ groups }: Places) => groups.flatMap(({ places }) => places)
const ownText = (own?: number) => own ? `${own} of its own` : ''

export function Preferences({ lobby, state }: Shown) {
  const content = useRef<HTMLDivElement>(null)
  const open = sections.filter(({ has }) => !has || has(state)).map(section => ({ ...section, places: section.places?.(state) })).filter(({ places }) => !places || placesIn(places).length)
  const at = open.find(({ id }) => id === state.section) ?? open[0]!, all = at.places ? placesIn(at.places) : []
  const place = (all.find(({ id }) => id === state.places[at.id]) ?? all[0])?.id ?? '', View = at.view
  // Another part starts at its top. In a low window the whole page scrolls instead.
  useLayoutEffect(() => { for (const box of ['.scroll', '.content']) content.current?.closest(box)?.scrollTo(0, 0) }, [at.id, place])
  return (
    <div class="scroll"><div class="page preferences">
      <div class="sections">
        <h1 tabIndex={-1}>Settings</h1>
        <nav aria-label="Settings">
          <ul>{open.map(({ id, name, icon }) => (
            <li key={id}><button type="button" aria-current={id === at.id ? 'page' : undefined} onClick={() => lobby.turnTo(id)}><Icon name={icon} /><span>{name}</span></button></li>
          ))}</ul>
        </nav>
        {at.places && all.length > 1 && (
          <nav aria-label={at.places.label}>
            {at.places.groups.map(({ title, places }) => places.length > 0 && <div key={title}>
              {title && <h3>{title}</h3>}
              <ul>{places.map(({ id, name, own }) => (
                <li key={id}><button type="button" aria-current={id === place ? 'true' : undefined} onClick={() => lobby.turnTo(at.id, id)}>
                  <span>{name}</span>{!!own && <small title={ownText(own)}>{own}<span class="heard"> of its own</span></small>}
                </button></li>
              ))}</ul>
            </div>)}
          </nav>
        )}
        {/* A narrow window has a list to choose from instead. */}
        <div class="jump">
          <select class="field" aria-label="Section" value={at.id} onChange={event => lobby.turnTo(event.currentTarget.value as SectionId)}>
            {open.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          {at.places && all.length > 1 && (
            <select class="field" aria-label={at.places.label} value={place} onChange={event => lobby.turnTo(at.id, event.currentTarget.value)}>
              {at.places.groups.map(({ title, places }) => {
                const options = places.map(({ id, name, own }) => <option key={id} value={id}>{name}{!!own && ` (${ownText(own)})`}</option>)
                return title ? places.length > 0 && <optgroup key={title} label={title}>{options}</optgroup> : options
              })}
            </select>
          )}
        </div>
      </div>
      <div class="part" ref={content}>
        <Return lobby={lobby} state={state} />
        {state.problem && <Notice text={state.problem} onClose={lobby.dismiss} />}
        {/* Where one place shows, its own name is the title. */}
        {!at.places && !at.titled && <h2 class="heading">{at.name}</h2>}
        <View key={at.id + '/' + place} lobby={lobby} state={state} place={place} />
      </div>
    </div></div>
  )
}
