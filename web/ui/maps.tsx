import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog, Selection } from '../../sdk/index'
import type { Room } from '../../shared/protocol'
import { fallback, findGame, findMap, megabytes, tooSmall, wished } from '../rules'
import { Button, Facts } from './controls'
import { players } from './games'

type Choice = Pick<Selection, 'gameId' | 'mapId'>

/** A browser brings only the radio button into view, and nobody sees that. */
const reveal = (radio: Element) => radio.parentElement!.scrollIntoView({ block: 'nearest' })

export function MapPicker({ catalog, included, current, party, online, onPick, onClose }:
  { catalog: Catalog; included: boolean; current: Room; party: number; online: boolean; onPick: (gameId: string, mapId: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState<Choice>({ gameId: current.gameId, mapId: current.mapId })
  useLayoutEffect(() => {
    dialog.current?.showModal()
    const radio = dialog.current?.querySelector<HTMLElement>(':checked')
    if (!radio) return
    radio.focus()
    reveal(radio)
  }, [])
  const chosen = findMap(catalog, choice)
  const way = chosen && wished(chosen, current.modePreference), map = way?.map
  const missing = map && fallback(catalog, map, current.modePreference)
  const game = findGame(catalog, choice.gameId)
  const several = catalog.games.length > 1

  function pick() {
    if (!online) return
    if (choice.gameId !== current.gameId || choice.mapId !== current.mapId) onPick(choice.gameId, choice.mapId)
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
                  const choose = () => setChoice({ gameId, mapId: item.id })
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
          <p class="mistake" role="status">{!online && 'Connection lost. Trying again.'}</p>
          <Button kind="quiet" onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button kind="primary" disabled={!online}>Use this map</Button>
        </div>
      </form>
    </dialog>
  )
}
