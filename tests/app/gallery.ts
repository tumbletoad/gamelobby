import { h, render } from 'preact'
import type { Lobby } from '../../web/lobby'
import { themeOf } from '../../web/profile'
import { findHeld, valuesOf } from '../../web/bindings'
import { followScale, holdScale } from '../../web/scale'
import { App } from '../../web/ui/app'
import { GuidePage } from '../../web/ui/guide'
import '../../web/ui/styles.css'
import '../../web/ui/library.css'
import '../../web/ui/cards.css'
import '../../web/ui/guide.css'
import '../../web/ui/documents.css'
import '../../web/ui/detail.css'
import '../../web/ui/controls.css'
import '../../web/ui/account.css'
import { states } from './fixtures'

const query = new URLSearchParams(location.search)
let state = states[query.get('state') ?? 'games']!
state = { ...state, profile: { ...state.profile, theme: query.get('theme') === 'dark' ? 'dark' : 'light', ...query.has('scale') && { scale: Number(query.get('scale')) } } }

// The real interface with a controller that only records what it was asked to do.
const calls: unknown[][] = []
const record = (name: string | symbol) => (...args: unknown[]) => { calls.push([name, ...args]) }
const account = new Proxy({}, { get: (_, name) => record(name) })
const lobby = new Proxy({}, {
  get: (_, name) => name === 'account' ? account : name === 'localSettings'
    ? (gameId: string) => valuesOf(findHeld(state.catalog.games, gameId, state.profile))
    : record(name)
}) as Lobby
// A browser in a party can fetch the next game ahead. The desktop app has them all.
Object.assign(window, { calls, holdScale, names: Object.keys(states), fetches: !state.desktop && state.page === 'party' && state.room?.phase === 'lobby' && !!state.room.gameId })
const page = query.get('state')?.startsWith('guide-page')
render(page ? h(GuidePage, { lobby, state, guide: state.guide! }) : h(App, { lobby, state }), document.getElementById('app')!)
if (page) {
  document.documentElement.dataset.theme = themeOf(state.profile)
  followScale(window, state.profile.scale)
}
