import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Catalog, Selection } from '../../sdk/index'
import { findGame, findMap, megabytes } from '../rules'
import { Button } from './controls'
import { players } from './games'

type Choice = Pick<Selection, 'gameId' | 'mapId'>

export function MapPicker({ catalog, current, party, online, onPick, onClose }:
  { catalog: Catalog; current: Choice; party: number; online: boolean; onPick: (gameId: string, mapId: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState<Choice>(current)
  useLayoutEffect(() => {
    dialog.current?.showModal()
    dialog.current?.querySelector<HTMLElement>(':checked')?.focus()
  }, [])
  const map = findMap(catalog, choice)
  const game = findGame(catalog, choice.gameId)

  function pick() {
    if (!online) return
    if (choice.gameId !== current.gameId || choice.mapId !== current.mapId) onPick(choice.gameId, choice.mapId)
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} class="picker" aria-labelledby="picker-title" onClose={onClose}
      onClick={event => event.target === dialog.current && dialog.current?.close()}>
      <form onSubmit={event => { event.preventDefault(); pick() }}>
        <h2 id="picker-title">Choose a map</h2>
        <div class="choices">
          <div class="list" role="radiogroup" aria-label="Maps">
            {catalog.games.map(({ id: gameId, name, maps }) => (
              <div key={gameId} role={catalog.games.length > 1 ? 'group' : undefined}
                aria-labelledby={catalog.games.length > 1 ? `picker-${gameId}` : undefined}>
                {catalog.games.length > 1 && <h3 id={`picker-${gameId}`}>{name}</h3>}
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
          {map && (
            <div class="detail">
              <img class="art" src={map.image} alt="" />
              <p class="tag">{game?.name}</p>
              <h3>{map.name}</h3>
              <p class="facts">{map.format}<i /><span>{players(map)}</span><i /><span>{megabytes(map.bytes)}</span></p>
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
