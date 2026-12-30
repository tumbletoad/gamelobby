import { h, render } from 'preact'
import { protocolVersion, type Catalog } from '../sdk/index'
import { Lobby } from './lobby'
import { App } from './ui/app'
import { Stopped } from './ui/shell'
import './ui/styles.css'

const root = document.getElementById('app')!

async function open() {
  const response = await fetch('/catalog.json', { cache: 'no-cache' })
  if (!response.ok) throw new Error(`The host answered ${response.status}.`)
  const catalog: Catalog = await response.json()
  if (catalog.protocolVersion !== protocolVersion) throw new Error('The host runs another version. Reload to update.')
  let queued = false
  const lobby: Lobby = new Lobby(catalog, () => {
    if (queued) return
    queued = true
    queueMicrotask(draw)
  })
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
