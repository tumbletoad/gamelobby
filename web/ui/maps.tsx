import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog, Selection } from '../../sdk/index'
import type { SelectedRoom } from '../../shared/protocol'
import { fallback, findGame, findMap, megabytes, players, tooSmall, wished } from '../rules'
import { Button, Facts } from './controls'

/** It counts for as long as the party plays what this player saw when they chose. */
type Choice = Pick<Selection, 'gameId' | 'mapId'> & { instead: string }

/** A browser brings only the radio button into view, and nobody sees that. */
const reveal = (radio: Element) => radio.parentElement!.scrollIntoView({ block: 'nearest' })

export function MapPicker({ catalog, included, current, party, online, onPick, onClose }:
  { catalog: Catalog; included: boolean; current: SelectedRoom; party: number; online: boolean; onPick: (choice: Choice) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { id: instead } = current.queue[0]!
  const [opened] = useState(instead)
  const [own, setChoice] = useState<Choice | null>(null)
  const choice = own?.instead === instead ? own : { gameId: current.gameId, mapId: current.mapId, instead }
  // Another choice of the party takes the mark along, and the keyboard with it.
  useLayoutEffect(() => {
    const list = dialog.current!, first = !list.open
    if (first) list.showModal()
    const radio = list.querySelector<HTMLElement>(':checked')
    if (!radio || !first && !document.activeElement?.matches('[name=map]')) return
    radio.focus()
    reveal(radio)
  }, [instead])
  const chosen = findMap(catalog, choice)
  const way = chosen && wished(chosen, current.modePreference), map = way?.map
  const missing = map && fallback(catalog, map, current.modePreference)
  const game = findGame(catalog, choice.gameId)
  const several = catalog.games.length > 1

  function pick() {
    if (!online) return
    if (choice.gameId !== current.gameId || choice.mapId !== current.mapId) onPick(choice)
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} class="picker" aria-labelledby="picker-title" onClose={onClose}
      onClick={event => event.target === dialog.current && dialog.current?.close()}>
      <form onSubmit={event => { event.preventDefault(); pick() }}>
        <h2 id="picker-title">{several ? 'Choose a game and map' : 'Choose a map'}</h2>
        <div class="choices">
          <div class="list" role="radiogroup" aria-label="Maps" onKeyUp={event => { if (event.key === 'Tab') reveal(event.target as Element) }}>
            {catalog.games.map(({ id: gameId, name, maps }) => (
              <div key={gameId} role={several ? 'group' : undefined}
                aria-labelledby={several ? `picker-${gameId}` : undefined}>
                {several && <h3 id={`picker-${gameId}`}>{name}</h3>}
                {maps.map(item => {
                  const { map: { format }, mode = format } = wished(item, current.modePreference)
                  const choose = () => setChoice({ gameId, mapId: item.id, instead })
                  return <label key={item.id} class="choice" onDblClick={pick}
                    // A press leaves the list where it is. Else the second one of a double click could land on another map.
                    onClick={event => {
                      const radio = event.currentTarget.querySelector('input')!
                      if (event.target === radio) return
                      event.preventDefault()
                      radio.focus({ preventScroll: true })
                      choose()
                    }}>
                    <input type="radio" name="map" checked={choice.gameId === gameId && choice.mapId === item.id}
                      onChange={event => { choose(); reveal(event.currentTarget) }} />
                    <img src={item.image} alt="" /><div><b>{item.name}
                      {current.gameId === gameId && current.mapId === item.id && <small>Current</small>}
                      {item.maxPlayers < party && <small class="mistake">{tooSmall}</small>}</b><span>{mode}</span></div><span>{players(item)}</span>
                  </label>
                })}
              </div>
            ))}
          </div>
          {game && map && (
            // It scrolls in a low window, and the keyboard has to get there too.
            <div key={`${choice.gameId}/${choice.mapId}`} class="detail" role="region" aria-label="Map details" tabIndex={0}>
              <img class="art" src={map.image} alt="" />
              <p class="tag">{game.name}</p>
              <h3>{map.name}</h3>
              <Facts items={[way.mode, map.format, players(map),
                included ? undefined : `${megabytes(map.bytes)} map, plus ${megabytes(game.coreBytes)} once for the game`]} />
              {missing && <p class="note">{missing}</p>}
              {map.maxPlayers < party && <p class="mistake">Your party has {party} players. This map holds {map.maxPlayers}.</p>}
              <p>{map.description}</p>
            </div>
          )}
        </div>
        <div class="row end">
          <p class="mistake" role="status">{!online ? 'Connection lost. Trying again.' : instead !== opened && `The next map is now ${findMap(catalog, current)?.name}. Choose again to replace it.`}</p>
          <Button kind="quiet" onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button kind="primary" disabled={!online}>Use this map</Button>
        </div>
      </form>
    </dialog>
  )
}
