import { useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import { validName } from '../../shared/protocol'
import { otherBuild, type Lobby, type State } from '../lobby'
import { inputCaution, megabytes, openingMap, partySizes, playedWith, tooSmall, wished, type GameMap } from '../rules'
import { Button, Facts, nameField, Notice } from './controls'
import { disclosure } from './internet'

const roundRuns = 'A round is in progress. We’ll try again when it ends.'
const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`

export const players = (map: GameMap) => partySizes([map])

export function Games({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, profile, problem, link, room, invited, waiting, pasted, guest, elsewhere } = state
  const [chosen, setChosen] = useState(room?.gameId ?? games[0]?.id)
  const [nameless, setNameless] = useState(false)
  const ownName = useRef<HTMLInputElement>(null)
  const invitationField = useRef<HTMLInputElement>(null)
  const mapsTitle = useRef<HTMLHeadingElement>(null)
  const game = games.find(({ id }) => id === chosen) ?? games[0]
  const busy = link === 'connecting' || link === 'reconnecting'

  function named(action: () => void) {
    const missing = !validName(profile.name.trim())
    setNameless(missing)
    if (missing) ownName.current?.focus()
    else action()
  }
  async function openInvite() {
    if (await lobby.openInvite()) return
    invitationField.current?.focus()
    invitationField.current?.select()
  }
  function stopWaiting() {
    lobby.withdraw()
    ;(guest ? ownName : invitationField).current?.focus()
  }
  const create = (gameId: string, mapId: string) => room
    ? (lobby.send({ type: 'select', gameId, mapId }), lobby.show('party'))
    : named(() => lobby.create(gameId, mapId))
  // Which game the party plays shows after joining, unless there is only one.
  const caution = games.length === 1 ? inputCaution(games[0]) : ''
  const isGuest = !!room && room.hostId !== state.selfId
  const party = room?.players.length ?? 0
  /** A party goes where everyone fits. Someone who starts one does not know yet how many will come. */
  function open(item: Game) {
    const map = room ? openingMap(item, party, room.gameId === item.id ? room.mapId : undefined) : item.maps[0]
    if (map) create(item.id, map.id)
  }

  const name = (
    <div class="entry">
      <label for="player-name">Your name</label>
      <input id="player-name" ref={ownName} data-start={invited || guest || !profile.name ? true : undefined}
        defaultValue={profile.name} aria-invalid={nameless} aria-describedby={[nameless && 'name-missing', guest && !room && 'guest-notice'].filter(Boolean).join(' ') || undefined}
        {...nameField(name => { setNameless(false); lobby.remember({ name }) })} />
      {nameless && <p id="name-missing" class="mistake">Choose a name first.</p>}
    </div>
  )

  if (guest?.used && !room) return (
    <div class="scroll"><div class="page invited">
      <h1 tabIndex={-1}>Ask for a new link</h1>
      {problem && <Notice text={problem} />}
      <p class="lead">A link over the internet works for one visit. Your friend can make another one.</p>
    </div></div>
  )
  if ((invited || guest) && !room) return (
    <div class="scroll"><form class="page invited" onSubmit={event => {
      event.preventDefault()
      named(() => void (guest ? lobby.enter() : lobby.join(invited)))
    }}>
      <h1 tabIndex={-1}>You are invited</h1>
      <p id={guest ? 'guest-notice' : undefined} class="lead">A friend asked you to join their party.{guest && ' ' + disclosure(guest.host)}</p>
      {problem && <Notice text={problem} />}
      {waiting && <Notice text={roundRuns} mistake={false} />}
      {caution && <Notice text={caution} mistake={false} />}
      {name}
      <div class="row">
        <Button kind="primary" disabled={busy}>{waiting ? 'Waiting' : busy ? 'Joining' : 'Join party'}</Button>
        {!guest && <Button kind="quiet" onClick={lobby.forgetInvitation}>Not now</Button>}
        {guest && waiting && <Button kind="quiet" onClick={stopWaiting}>Stop waiting</Button>}
      </div>
    </form></div>
  )

  return (
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>Games</h1>
      {problem && <Notice text={problem} onClose={lobby.dismiss}>
        {elsewhere && problem === otherBuild(elsewhere) && <Button onClick={() => void openInvite()}>Open in browser</Button>}
      </Notice>}
      {waiting && <Notice text={roundRuns} mistake={false}><Button onClick={stopWaiting}>Stop waiting</Button></Notice>}
      {!room && (
        <div class="entrance">
          {name}
          <form class="entry" onSubmit={event => { event.preventDefault(); named(() => void lobby.join(pasted)) }}>
            <label for="invitation">Join a friend</label>
            <div class="row">
              <input id="invitation" ref={invitationField} class="field" autocomplete="off" spellcheck={false} placeholder="Invitation link"
                value={pasted} onInput={event => lobby.paste(event.currentTarget.value)} />
              <Button disabled={busy || !pasted.trim()}>Join</Button>
            </div>
          </form>
        </div>
      )}
      {!games.length && <p class="lead">This host has no games installed.</p>}
      <div class="cards">
        {games.map(item => (
          <GameCard key={item.id} game={item} included={!!state.desktop} busy={busy || isGuest} inParty={!!room}
            onCreate={() => open(item)}
            onMaps={games.length > 1 ? () => {
              setChosen(item.id)
              mapsTitle.current?.focus({ preventScroll: true })
              mapsTitle.current?.scrollIntoView({ block: 'start' })
            } : undefined} />
        ))}
      </div>
      {game && (
        // A guest can press nothing here. Without a stop for the keyboard Safari has nothing to scroll from.
        <section aria-labelledby="maps-title" tabIndex={isGuest ? 0 : undefined}>
          <h2 id="maps-title" ref={mapsTitle} tabIndex={-1}>{games.length > 1 ? `Maps in ${game.name}` : 'Maps'}</h2>
          <p class="note">{!room ? 'Choose a map to create a party on it.' : isGuest ? 'The host chooses the map.' : 'Choose a map for your party.'}</p>
          <div class="maps">
            {game.maps.map(map => {
              const small = !isGuest && map.maxPlayers < party && tooSmall
              const { map: { format }, mode = format } = wished(map, room?.modePreference)
              return (
                <button key={map.id} type="button" class="map" disabled={busy || isGuest} onClick={() => create(game.id, map.id)}
                  aria-label={`${room ? 'Choose' : 'Create a party on'} ${map.name}, ${mode}, ${players(map)}${small ? `. ${small}` : ''}`}>
                  <img src={map.image} alt="" loading="lazy" />
                  <span><b>{map.name}</b>{mode}<small>{players(map)}</small>{small && <small class="mistake">{small}</small>}</span>
                </button>
              )
            })}
          </div>
        </section>
      )}
    </div></div>
  )
}

/** The desktop app holds every game and map, also in a friend's party. A browser still has to download them. */
function GameCard({ game, included, busy, inParty, onCreate, onMaps }:
  { game: Game; included: boolean; busy: boolean; inParty: boolean; onCreate: () => void; onMaps?: () => void }) {
  const inputs = playedWith(game)
  return (
    <article class="game">
      <img class="art" src={game.image} alt="" />
      <div>
        <p class="tag">{game.genre}</p>
        <h2>{game.name}</h2>
        <p>{game.description}</p>
        <Facts items={[count(game.maps.length, 'map'), partySizes(game.maps), inputs && inputs[0]!.toUpperCase() + inputs.slice(1),
          included ? 'Included in the app' : `${megabytes(game.coreBytes)} once, plus each map you play`]} />
        <div class="row">
          <Button kind="primary" disabled={busy} onClick={onCreate}>{inParty ? 'Choose game' : 'Create party'}</Button>
          {onMaps && <Button kind="quiet" onClick={onMaps}>See maps</Button>}
        </div>
      </div>
    </article>
  )
}
