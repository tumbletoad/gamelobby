import type { Command, Event, Match } from '../shared/protocol'
import { handshake } from '../sdk/connect'

// Only the current game's private port can deliver messages for this round.
// Game code never receives the invitation, a socket, or lobby control commands.
export function mountGame(match: Match, selfId: string, send: (msg: Command) => void) {
  const frame = document.createElement('iframe')
  frame.title = 'Arena'
  frame.sandbox.add('allow-scripts', 'allow-pointer-lock')
  frame.referrerPolicy = 'no-referrer'
  frame.src = '/arena/'
  frame.style.cssText = 'position:fixed;inset:48px 0 0;width:100%;height:calc(100% - 48px);border:0;background:#101316'
  let port: MessagePort | undefined
  let started = false
  let ready = false
  const matchId = match.id

  function accept(event: MessageEvent) {
    if (event.source !== frame.contentWindow || event.origin !== 'null' ||
        event.data !== handshake || event.ports.length !== 1 || port) return
    port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (!data || typeof data !== 'object') return
      if (data.type === 'capture') {
        // Let the game use the entire viewport until the player presses Escape.
        const engaged = data.active === true
        document.getElementById('app')!.hidden = engaged
        frame.style.top = engaged ? '0' : '48px'
        frame.style.height = engaged ? '100%' : 'calc(100% - 48px)'
      } else if (data.type === 'ready' && !ready) {
        ready = true
        send({ type: 'ready', matchId })
      } else if (started && data.type === 'data') {
        send({ type: 'data', matchId, payload: data.payload })
      } else if (started && selfId === match.hostId &&
          (data.type === 'update' || data.type === 'finish')) {
        send({ type: data.type, matchId, scores: data.scores })
      }
    }
    port.postMessage({ type: 'init', match, selfId })
  }
  window.addEventListener('message', accept)
  document.body.append(frame)

  return {
    matchId,
    start() {
      if (started || !ready) return
      started = true
      port?.postMessage({ type: 'start' })
    },
    deliver(msg: Extract<Event, {type: 'data'}>) {
      if (started && msg.matchId === matchId) port?.postMessage(msg)
    },
    dispose() {
      window.removeEventListener('message', accept)
      port?.close()
      frame.remove()
      document.getElementById('app')!.hidden = false
    }
  }
}
