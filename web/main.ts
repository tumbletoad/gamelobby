import { h, render } from 'preact'
import { fetchCatalog, noGames } from './catalog'
import { Lobby } from './lobby'
import { guestLink } from './rules'
import { App } from './ui/app'
import { Stopped } from './ui/shell'
import './ui/styles.css'

const root = document.getElementById('app')!

async function open() {
  // The link leaves the address bar at once. Nothing uses it before the player joins.
  const link = guestLink(location.hash)
  if (link) history.replaceState(null, '', location.pathname)
  const { catalog, relay } = link ? { catalog: noGames, relay: true } : await fetchCatalog()
  let queued = false
  const lobby: Lobby = new Lobby(relay ? noGames : catalog, () => {
    if (queued) return
    queued = true
    queueMicrotask(draw)
  }, relay ? link : undefined)
  function draw() {
    queued = false
    render(h(App, { lobby, state: lobby.state }), root)
  }
  draw()
}

open().catch((error: unknown) => {
  const reason = error instanceof Error && !(error instanceof TypeError) ? error.message : 'The host did not answer.'
  render(h(Stopped, { reason }), root)
})
