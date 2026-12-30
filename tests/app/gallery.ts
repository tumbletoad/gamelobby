import { h, render } from 'preact'
import type { Lobby } from '../../web/lobby'
import { fitSettings } from '../../web/profile'
import { App } from '../../web/ui/app'
import '../../web/ui/styles.css'
import { catalog, states } from './fixtures'

const query = new URLSearchParams(location.search)
let state = states[query.get('state') ?? 'games']!
state = { ...state, profile: { ...state.profile, theme: query.get('theme') === 'dark' ? 'dark' : 'light' } }

// The real interface with a controller that only records what it was asked to do.
const calls: unknown[][] = []
const lobby = new Proxy({}, {
  get: (_, name) => name === 'localSettings'
    ? (gameId: string) => fitSettings(catalog.games.find(game => game.id === gameId)!.localSettings, state.profile.games[gameId]?.local)
    : (...args: unknown[]) => { calls.push([name, ...args]) }
}) as Lobby
Object.assign(window, { calls })
render(h(App, { lobby, state }), document.getElementById('app')!)
