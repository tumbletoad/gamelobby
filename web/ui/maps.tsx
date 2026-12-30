import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog, Selection } from '../../sdk/index'
import { findGame, findMap, megabytes } from '../rules'
import { Button, Facts } from './controls'
import { players } from './games'

type Choice = Pick<Selection, 'gameId' | 'mapId'>

export function MapPicker({ catalog, included, current, party, online, onPick, onClose }:
  { catalog: Catalog; included: boolean; current: Choice; party: number; online: boolean; onPick: (gameId: string, mapId: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState<Choice>(current)
  useLayoutEffect(() => {
    dialog.current?.showModal()
    dialog.current?.querySelector<HTMLElement>(':checked')?.focus()
  }, [])
  const map = findMap(catalog, choice)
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
          <div class="list" role="radiogroup" aria-label="Maps">
            {catalog.games.map(({ id: gameId, name, maps }) => (
              <div key={gameId} role={several ? 'group' : undefined}
                aria-labelledby={several ? `picker-${gameId}` : undefined}>
                {several && <h3 id={`picker-${gameId}`}>{name}</h3>}
                {maps.map(item => (
                  <label key={item.id} class="choice" onDblClick={pick}>
                    <input type="radio" name="map" checked={choice.gameId === gameId && choice.mapId === item.id}
                      onChange={() => setChoice({ gameId, mapId: item.id })} />
                    <img src={item.image} alt="" /><b>{item.name}
                      {current.gameId === gameId && current.mapId === item.id && <small>Current</small>}
                      {item.maxPlayers < party && <small class="mistake">Too small for your party</small>}</b><span>{item.format}</span><span>{players(item)}</span>
                  </label>
                ))}
              </div>
            ))}
          </div>
          {game && map && (
            // It scrolls in a low window, and the keyboard has to get there too.
            <div class="detail" role="region" aria-label="Map details" tabIndex={0}>
              <img class="art" src={map.image} alt="" />
              <p class="tag">{game.name}</p>
              <h3>{map.name}</h3>
              <Facts items={[map.format, players(map),
                included ? undefined : `${megabytes(map.bytes)} map, plus ${megabytes(game.coreBytes)} once for the game`]} />
              <p>{map.description}</p>
              {map.maxPlayers < party && <p class="mistake">Your party has {party} players. This map holds {map.maxPlayers}.</p>}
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
