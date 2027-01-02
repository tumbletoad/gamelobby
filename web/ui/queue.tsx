import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { advanceDelay, type Room, type SelectedRoom } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { findGame, findMap } from '../rules'
import { Button, clickOnce, follow, pressOnce, Switch } from './controls'
import { Icon } from './icons'

/** The first round of the queue can no longer change place. */
export const isLocked = ({ phase, advanceAt }: Room) => phase !== 'lobby' || advanceAt !== undefined

/** What the party plays after this. Everyone adds to it, and the host keeps the order. */
export function UpNext({ lobby, state: { catalog, selfId }, room, online }: { lobby: Lobby; state: State; room: SelectedRoom; online: boolean }) {
  const isHost = room.hostId === selfId, coming = room.queue.slice(1)
  const box = useRef<HTMLElement>(null)
  useFocusInRow(box)
  return (
    <section ref={box} class="queue" aria-labelledby="queue-title">
      <header>
        <h2 id="queue-title">Up next</h2>{coming.length > 0 && <span>{coming.length}</span>}
        <Button icon="plus" kind="quiet" onClick={() => lobby.show('games')}>Add a game</Button>
      </header>
      {coming.length ? (
        <ol>{coming.map((item, index) => {
          const game = findGame(catalog, item.gameId), map = findMap(catalog, item), at = index + 1
          if (!game || !map) return
          const first = at === 1 && !isLocked(room)
          const to = (beforeId: string | null) => lobby.send({ type: 'queue-move', id: item.id, beforeId })
          return (
            <li key={item.id} data-entry={item.id}>
              <img src={map.image} alt="" loading="lazy" />
              <div><b>{map.name}</b><small>{game.name}{item.addedById !== selfId && `, added by ${item.addedBy}`}</small></div>
              {isHost && <>
                <button type="button" data-act="up" class="star up" disabled={!online || at === 1 && !first} aria-label={first ? `Play ${map.name} first` : `Move ${map.name} up`} title={first ? 'Play this first' : 'Move up'}
                  {...pressOnce} onClick={() => to(room.queue[at - 1]!.id)}><Icon name="down" /></button>
                <button type="button" data-act="down" class="star" disabled={!online || at === coming.length} aria-label={`Move ${map.name} down`} title="Move down"
                  {...pressOnce} onClick={() => to(room.queue[at + 2]?.id ?? null)}><Icon name="down" /></button>
              </>}
              {(isHost || item.addedById === selfId) && <button type="button" data-act="remove" class="star" disabled={!online} aria-label={`Remove ${map.name} from the queue`} title="Remove"
                {...pressOnce} onClick={clickOnce(() => lobby.send({ type: 'queue-remove', id: item.id }))}><Icon name="close" /></button>}
            </li>
          )
        })}</ol>
      ) : <p class="note">Everyone can add a game. Without one the host can play this again.</p>}
      {isHost && (coming.length > 0 || room.autoNext) && (
        <div class="setting">
          <div><label for="auto-next">Start the next round automatically</label><p id="auto-next-about">There are ten seconds between two rounds. Stop turns this off.</p></div>
          <Switch id="auto-next" checked={room.autoNext} disabled={!online} describedBy="auto-next-about" onChange={enabled => lobby.send({ type: 'auto-next', enabled })} />
        </div>
      )}
    </section>
  )
}

/** A round that moves or leaves takes its buttons along. The keyboard stays on the same button, or goes to the round that took its place. */
function useFocusInRow(box: { current: HTMLElement | null }) {
  const from = box.current?.contains(document.activeElement) ? document.activeElement as HTMLElement : null
  const row = from?.closest<HTMLElement>('[data-entry]')
  const place = row && [...row.parentElement!.children].indexOf(row), entry = row?.dataset.entry, act = from?.dataset.act
  useLayoutEffect(() => {
    if (place == null) return
    const rows = [...box.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? []]
    if (rows[place] === row && !from!.matches(':disabled') && document.activeElement === from) return
    const next = rows.find(({ dataset }) => dataset.entry === entry) ?? rows[Math.min(place, rows.length - 1)]
    const button = next?.querySelector<HTMLElement>(`[data-act=${act}]:not(:disabled)`) ?? next?.querySelector<HTMLElement>('button:not(:disabled)') ?? box.current?.querySelector<HTMLElement>('header button')
    follow(button)
  })
}

/** On every other page, because the round takes everyone back to the party or the server. When somebody stops the countdown, the same words say why. */
export function Coming({ lobby, state: { selfId, due }, room }: { lobby: Lobby; state: State; room: Room }) {
  const counting = room.advanceAt !== undefined
  return (
    <div class="unsaved">
      <div class="notice">
        <Icon name="info" /><p role="status">{counting ? startText(room, selfId) : room.note}</p>
        {counting && due !== null && <Countdown due={due} />}
        {counting && room.hostId === selfId && <Button onClick={() => lobby.send(room!.publicServer ? { type: 'return' } : { type: 'auto-next', enabled: false })}>Stop</Button>}
      </div>
    </div>
  )
}

/** Stop is the host's, and does more than end this countdown. */
export function startText({ seats, spectators, hostId }: Room, selfId: string) {
  const place = spectators.includes(selfId) ? '. You will watch.' : seats.includes(selfId) ? '.' : ', without you.'
  return 'The next round starts automatically' + place + (hostId === selfId ? ' Stop turns this off.' : '')
}

/** Seconds until the next round. */
export function Countdown({ due }: { due: number }) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return <b class="countdown" role="timer" aria-label="Seconds until the next round">{Math.ceil(Math.min(advanceDelay, Math.max(0, due - now)) / 1000)}</b>
}
