import { h, render } from 'preact'
import { fetchCatalog, noGames } from './catalog'
import { Lobby } from './lobby'
import { takeLink } from './rules'
import { App } from './ui/app'
import { Stopped } from './ui/shell'
import './ui/styles.css'
import './ui/library.css'
import './ui/guide.css'
import './ui/controls.css'

const root = document.getElementById('app')!

async function open() {
  let { link, updated } = takeLink()
  // The link leaves the address bar at once, also when it arrives while the page still starts. Nothing uses it before the player joins.
  const take = () => { link = takeLink().link || link }
  let start = { catalog: noGames, relay: true }
  if (!link) {
    window.addEventListener('hashchange', take)
    start = await fetchCatalog().finally(() => window.removeEventListener('hashchange', take))
    // The answer can arrive before the news of a link that is already there.
    take()
  }
  const { catalog, relay } = start
  let queued = false
  const lobby: Lobby = new Lobby(relay ? noGames : catalog, () => {
    if (queued) return
    queued = true
    queueMicrotask(draw)
  }, relay ? link : undefined, updated)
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
