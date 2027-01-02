import { h, render } from 'preact'
import { fetchCatalog, noGames } from './catalog'
import { portable } from '../shared/sync'
import { Lobby } from './lobby'
import { accountClient } from './network/accounts'
import { loadProfile } from './profile'
import { takeLink } from './rules'
import { followScale } from './scale'
import { App } from './ui/app'
import { Stopped } from './ui/shell'
import './ui/styles.css'
import './ui/library.css'
import './ui/cards.css'
import './ui/guide.css'
import './ui/documents.css'
import './ui/detail.css'
import './ui/controls.css'
import './ui/account.css'

const root = document.getElementById('app')!

/** So far an account service exists on this computer only. The client refuses any other address, and then the page goes on without. */
function accountsHere(games: Parameters<typeof portable>[0]) {
  try { return accountClient(location.origin, portable(games)) } catch { return undefined }
}

async function open() {
  let { link, updated } = takeLink()
  // The link leaves the address bar at once, also when it arrives while the page still starts. Nothing uses it before the player joins.
  const take = () => { link = takeLink().link || link }
  let start: Awaited<ReturnType<typeof fetchCatalog>> = { catalog: noGames, relay: true }
  if (!link) {
    window.addEventListener('hashchange', take)
    start = await fetchCatalog().finally(() => window.removeEventListener('hashchange', take))
    // The answer can arrive before the news of a link that is already there.
    take()
  }
  const { catalog, relay, directory, accounts } = start
  let queued = false
  const lobby: Lobby = new Lobby(relay ? noGames : catalog, () => {
    if (queued) return
    queued = true
    queueMicrotask(draw)
  }, relay ? link : undefined, updated, directory, accounts && accountsHere(catalog.games), accounts)
  function draw() {
    queued = false
    render(h(App, { lobby, state: lobby.state }), root)
  }
  draw()
}

open().catch((error: unknown) => {
  followScale(window, loadProfile().scale)
  const reason = error instanceof Error && !(error instanceof TypeError) ? error.message : 'The host did not answer.'
  render(h(Stopped, { reason }), root)
})
