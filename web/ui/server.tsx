import { useState } from 'preact/hooks'
import { serverName } from '../../shared/directory'
import { selectionKey, type SelectedRoom } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { fallback, findGame, findMap, launchBlocker, modeName, pausedAdvice } from '../rules'
import { Columns } from './columns'
import { Confirm } from './confirm'
import { Button, Notice } from './controls'
import { Members } from './members'
import { Board, lost, mainOf, Setup, Stage, type Tab, type View } from './party'
import { canReserve, onlyWatches, PlaceAction } from './places'
import { Countdown, startText } from './queue'
import { sameSetup } from './results'
import { Companions } from './visit'

type Server = NonNullable<SelectedRoom['publicServer']>

/** An open server from the inside. Its rounds follow each other without anybody choosing, and whoever comes halfway plays the next one. */
export function ServerRoom({ lobby, state, room, server }: { lobby: Lobby; state: State; room: SelectedRoom; server: Server }) {
  const [tab, setTab] = useState<Tab>('you'), [view, setView] = useState<View>('result')
  const { catalog, selfId, link, problem, paused, due } = state
  const game = findGame(catalog, room.gameId), map = findMap(catalog, room)
  if (!game || !map) return <Notice text="This server plays something your version does not have. Reload GameLobby." />
  const online = link === 'online', resting = room.phase === 'lobby', own = room.hostId === selfId
  const watching = room.spectators.includes(selfId), waiting = server.waiting.includes(selfId), visits = onlyWatches(room, selfId)
  const coming = room.advanceAt !== undefined, blocker = launchBlocker(room, map)
  const place = room.seats.includes(selfId) || waiting
  const free = room.seats.length + server.waiting.length < server.places
  // Somebody who came with friends cannot come back alone.
  const again = (state.home?.room.players.length ?? 1) > 1 ? 'Choose Play on the next visit of your party.' : !free ? 'Rejoin as a player once a place is free.' : state.home ? 'Go back and rejoin as a player.' : 'Leave and rejoin as a player.'
  const next = waiting ? 'You have a place in the next one.' : watching || place ? ''
    : visits ? `${game.spectators ? 'You can watch it.' : 'Nobody can watch this game.'} ${again}`
    : free ? 'You can join the next round.' : 'All places in the next round are taken.'
  const status = !online ? (place ? lost : 'Connection lost. Reconnecting to the server.')
    : !resting ? `${room.phase === 'loading' ? 'The round is loading.' : 'A round is running.'} ${next}`
    : coming ? startText(room, selfId)
    : visits ? `You are here to watch. ${again}`
    : server.rotating ? `${blocker || 'Waiting for everyone to connect.'} The next round then starts by itself.`
    : own ? blocker || 'Ready to launch. After this round the next ones start by themselves.' : 'Waiting for the host to launch.'
  // A press on the old round must not activate its replacement when the owner lets go.
  const launchKey = selectionKey(room, { type: 'launch' })
  const watch = (spectating: boolean) => lobby.send({ type: 'spectate', spectating })
  return (
    <>
    <div class="scroll"><div class="page">
      <h1 tabIndex={-1}>{own ? 'Your server' : serverName(server.id)}</h1>
      {room.note && <Notice text={room.note} mistake={false} />}
      <Columns main={mainOf(room)}
        top={<Stage lobby={lobby} state={state} room={room} game={game} map={map} />}
        board={<Board lobby={lobby} state={state} room={room} game={game} map={map} open={online && resting} view={view} setView={setView} />}
        queue={<Rotation state={state} room={room} />}
        side={<>
          {state.home && <Companions lobby={lobby} home={state.home} />}
          <Members lobby={lobby} state={state} room={room} />
        </>}
        setup={<Setup lobby={lobby} state={state} room={room} map={map} isHost={own} online={online && resting} tab={tab} setTab={setTab} />} />
    </div></div>
      <footer class="launch">
        <div class="state">
          {paused && <Notice text={pausedAdvice(findGame(catalog, paused)?.name ?? 'a game', !!state.desktop)}><Button onClick={lobby.resume}>Allow games</Button></Notice>}
          {problem && <Notice text={problem} onClose={lobby.dismiss} />}
          {(!problem || coming) && <div class="next">{coming && online && due !== null && <Countdown due={due} />}<p id="launch-status" role="status" tabIndex={-1}>{status}</p></div>}
          <p class="missing" role="status">{fallback(catalog, map, room.modePreference)}</p>
        </div>
        <div class="row">
          <LeaveServer lobby={lobby} own={own} home={!!state.home} />
          {own && !resting && <Confirm icon="stop" ask="End for everyone?" disabled={!online} onConfirm={() => lobby.send({ type: 'return' })}>End match</Confirm>}
          {own && resting && server.rotating && <Button id="stop" disabled={!online} onClick={() => lobby.send({ type: 'return' })}>Stop</Button>}
          <PlaceAction lobby={lobby} room={room} map={map} selfId={selfId} online={online} />
          {game.spectators && !resting && !watching && (waiting
            ? <Confirm icon="watch" ask="Give up your place?" disabled={!online} onConfirm={() => watch(true)}>Watch</Confirm>
            : <Button kind={canReserve(room, selfId) ? 'plain' : 'primary'} icon="watch" disabled={!online} onClick={() => watch(true)}>Watch</Button>)}
          {own && resting && <Button key={launchKey} id="launch" kind="primary" icon="play" disabled={!online || !!blocker} onClick={() => lobby.launch(launchKey)}>{coming ? 'Launch now' : sameSetup(room) ? 'Rematch' : 'Launch'}</Button>}
        </div>
      </footer>
    </>
  )
}

/** A server ends with its owner. A party waits for whoever came with one. */
export function LeaveServer({ lobby, own, home }: { lobby: Lobby; own: boolean; home: boolean }) {
  const words = own ? 'Close server' : home ? 'Back to party' : 'Leave'
  return <Confirm kind="quiet" icon="leave" hint={words} ask={own ? 'Close it for everyone?' : 'Leave the server?'} onConfirm={lobby.leave}>{words}</Confirm>
}

/** Every round the server plays, over and over. */
function Rotation({ state: { catalog, ahead }, room }: { state: State; room: SelectedRoom }) {
  return (
    <section class="queue" aria-labelledby="queue-title">
      <header><h2 id="queue-title">Rotation</h2><span>{room.queue.length}</span></header>
      <ol>{room.queue.map((item, index) => {
        const game = findGame(catalog, item.gameId), map = findMap(catalog, item)
        if (!game || !map) return
        const at = index ? '' : room.phase === 'lobby' ? 'next' : 'now'
        const coming = index === Math.min(1, room.queue.length - 1) && ahead?.gameId === item.gameId && ahead.mapId === item.mapId && `downloading ${Math.round(ahead.progress * 100)}%`
        return (
          <li key={item.id} aria-current={index ? undefined : 'step'}>
            <img src={map.image} alt="" loading="lazy" />
            <div><b>{map.name}</b><small>{[game.name, modeName(map, item.modeId), at, coming].filter(Boolean).join(', ')}</small></div>
          </li>
        )
      })}</ol>
    </section>
  )
}
