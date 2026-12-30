import type { GameSession, Match } from './index'

export const handshake = 'gamelobby:connect:1'

type Delivery =
  | { type: 'init'; selfId: string; match: Match }
  | { type: 'start' }
  | { type: 'data'; sender: string; payload: unknown }
  | { type: 'left'; id: string }

/** Request a private channel from the embedding lobby. A session lasts one round. */
export function connect(): Promise<GameSession> {
  if (parent === window) return Promise.reject(new Error('Launch this game from GameLobby.'))
  return new Promise((resolve, reject) => {
    const { port1: port, port2 } = new MessageChannel()
    const timeout = setTimeout(() => {
      port.close()
      reject(new Error('GameLobby did not respond.'))
    }, 10000)
    let initialized = false
    let start: Parameters<GameSession['onStart']>[0] | undefined
    let message: Parameters<GameSession['onMessage']>[0] | undefined
    let left: Parameters<GameSession['onLeave']>[0] | undefined
    port.onmessage = ({ data }: MessageEvent<Delivery>) => {
      if (data.type === 'init' && !initialized) {
        clearTimeout(timeout)
        initialized = true
        document.addEventListener('pointerlockchange', () => {
          port.postMessage({ type: 'capture', active: !!document.pointerLockElement })
        })
        resolve({
          selfId: data.selfId, match: data.match,
          ready: () => port.postMessage({ type: 'ready' }),
          onStart: fn => { start = fn },
          send: payload => port.postMessage({ type: 'data', payload }),
          onMessage: fn => { message = fn },
          onLeave: fn => { left = fn },
          update: scores => port.postMessage({ type: 'update', scores }),
          finish: scores => port.postMessage({ type: 'finish', scores }),
        })
      } else if (data.type === 'start') start?.()
      else if (data.type === 'data') message?.(data.sender, data.payload)
      else if (data.type === 'left') left?.(data.id)
    }
    // The opaque game frame knows no parent origin. This carries no identity or credentials.
    parent.postMessage(handshake, '*', [port2])
  })
}
