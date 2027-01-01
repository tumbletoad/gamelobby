// A round whose preparation stands still: what the loading screen says, how often a screen reader hears it, and when it ends.
import { h, render } from 'preact'
import type { Room } from '../../shared/protocol'
import type { Lobby, State } from '../../web/lobby'
import { MatchBar } from '../../web/ui/match'
import '../../web/ui/styles.css'
import { states } from './fixtures'

const start = states['loading-unmeasured']!
const heard: string[] = []
const lobby = { localSettings: () => ({}), send() {}, leave() {} } as unknown as Lobby
let state: State = start

function show(patch: Partial<State> & { ready?: string[]; round?: string; phase?: 'lobby'; loading?: Room['loading'] }) {
  const { ready, round, phase, loading, ...rest } = patch
  const room = { ...state.room!, ...ready && { ready }, ...loading && { loading }, ...phase && { phase } }
  if (round) room.match = { ...room.match!, id: round }
  state = { ...state, ...rest, room }
  render(phase ? null : h(MatchBar, { lobby, state, room, match: room.match! }), document.getElementById('app')!)
}
show({})
new MutationObserver(() => {
  const text = [...document.querySelectorAll('.loading [role=status]')].map(node => node.textContent).join('')
  if (text && text !== heard.at(-1)) heard.push(text)
}).observe(document.body, { subtree: true, childList: true, characterData: true })
Object.assign(window, { show, heard })
