import { useRef, useState } from 'preact/hooks'
import type { Game } from '../../sdk/index'
import { validName } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { megabytes } from '../rules'
import { Button, Notice } from './controls'
import { disclosure } from './internet'

const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`

export function players({ minPlayers: min, maxPlayers: max }: { minPlayers: number; maxPlayers: number }): string {
  return min === max ? count(max, 'player') : `${min} to ${max} players`
}

export function Games({ lobby, state }: { lobby: Lobby; state: State }) {
  const { catalog: { games }, profile, problem, link, room, invited, guest } = state
  const [chosen, setChosen] = useState(games[0]?.id)
  const [invitation, setInvitation] = useState('')
  const [nameless, setNameless] = useState(false)
  const nameField = useRef<HTMLInputElement>(null)
  const mapsTitle = useRef<HTMLHeadingElement>(null)
  const game = games.find(({ id }) => id === chosen) ?? games[0]
  const busy = link === 'connecting' || (!!room && link !== 'online')

  function named(action: () => void) {
    const missing = !validName(profile.name.trim())
    setNameless(missing)
    if (missing) nameField.current?.focus()
    else action()
  }
  const create = (gameId: string, mapId: string) => room
    ? (lobby.send({ type: 'select', gameId, mapId }), lobby.show('party'))
    : named(() => lobby.create(gameId, mapId))
  const isGuest = !!room && room.hostId !== state.selfId

  const name = (
    <div class="entry">
      <label for="player-name">Your name</label>
      <input id="player-name" ref={nameField} class="field" maxLength={24} data-start={invited || guest || !profile.name ? true : undefined} autocomplete="nickname" spellcheck={false}
        value={profile.name} aria-invalid={nameless} aria-describedby={[nameless && 'name-missing', guest && !room && 'guest-notice'].filter(Boolean).join(' ') || undefined}
        onInput={event => { setNameless(false); lobby.remember({ name: event.currentTarget.value }) }} />
      {nameless && <p id="name-missing" class="mistake">Friends need a name to recognise you.</p>}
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
      {name}
      <div class="row">
        <Button kind="primary" disabled={busy}>{busy ? 'Joining' : 'Join party'}</Button>
        {!guest && <Button kind="quiet" onClick={lobby.forgetInvitation}>Not now</Button>}
      </div>
    </form></div>
  )

  return (
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>Games</h1>
      {problem && <Notice text={problem} onClose={lobby.dismiss} />}
      {!room && (
        <div class="entrance">
          {name}
          <form class="entry" onSubmit={event => { event.preventDefault(); named(() => void lobby.join(invitation)) }}>
            <label for="invitation">Join a friend</label>
            <div class="row">
              <input id="invitation" class="field" autocomplete="off" spellcheck={false} placeholder="Invitation link"
                value={invitation} onInput={event => setInvitation(event.currentTarget.value)} />
              <Button disabled={busy || !invitation.trim()}>Join</Button>
            </div>
          </form>
        </div>
      )}
      {!games.length && <p class="lead">This host has no games installed.</p>}
      <div class="games">
        {games.map(item => (
          <GameCard key={item.id} game={item} busy={busy || isGuest} inParty={!!room}
            onCreate={() => item.maps[0] && create(item.id, item.maps[0].id)}
            onMaps={games.length > 1 ? () => { 
              setChosen(item.id)
              mapsTitle.current?.focus({ preventScroll: true })
              mapsTitle.current?.scrollIntoView({ block: 'start' })
            } : undefined} />
        ))}
      </div>
      {game && (
        <section aria-labelledby="maps-title">
          <h2 id="maps-title" ref={mapsTitle} tabIndex={-1}>{games.length > 1 ? `Maps in ${game.name}` : 'Maps'}</h2>
          <p class="note">{!room ? 'Choose a map to create a party on it.' : isGuest ? 'The host chooses the map.' : 'Choose a map for your party.'}</p>
          <div class="maps">
            {game.maps.map(map => (
              <button key={map.id} type="button" class="map" disabled={busy || isGuest} onClick={() => create(game.id, map.id)}
                aria-label={`${room ? 'Choose' : 'Create a party on'} ${map.name}, ${map.format}`}>
                <img src={map.image} alt="" loading="lazy" />
                <span><b>{map.name}</b>{map.format}<small>{players(map)}</small></span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div></div>
  )
}

function GameCard({ game, busy, inParty, onCreate, onMaps }:
  { game: Game; busy: boolean; inParty: boolean; onCreate: () => void; onMaps?: () => void }) {
  const seats = Math.max(...game.maps.map(map => map.maxPlayers))
  return (
    <article class="game">
      <img class="art" src={game.image} alt="" />
      <div>
        <p class="tag">{game.genre}</p>
        <h2>{game.name}</h2>
        <p>{game.description}</p>
        <p class="facts">{count(game.maps.length, 'map')}<i />Up to {seats} players<i />{megabytes(game.coreBytes)} once, plus each map you play</p>
        <div class="row">
          <Button kind="primary" disabled={busy} onClick={onCreate}>{inParty ? 'Choose game' : 'Create party'}</Button>
          {onMaps && <Button kind="quiet" onClick={onMaps}>See maps</Button>}
        </div>
      </div>
    </article>
  )
}
