import type { GameSession, Match, Settings } from './index.ts'

export const handshake = 'gamelobby:connect:2'
export type Assets = Record<'core' | 'map', Map<string, Blob>>

type Delivery =
  | { type: 'init'; selfId: string; match: Match; localSettings: Settings; assets: Assets; preparing?: true; spectator?: true }
  | { type: 'assets'; assets: Assets }
  | { type: 'settings'; settings: Settings }
  | { type: 'start' }
  | { type: 'data'; sender: 'server'; payload: Uint8Array }

/** Request a private channel from the embedding lobby. A session lasts one round. */
export function connect(): Promise<GameSession> {
  if (parent === window) return Promise.reject(new Error('Launch this game from GameLobby.'))
  return new Promise((resolve, reject) => {
    const { port1: port, port2 } = new MessageChannel()
    const timeout = setTimeout(() => {
      port.close()
      reject(new Error('GameLobby did not respond.'))
    }, 10_000)
    let session: GameSession | undefined
    let start: Parameters<GameSession['onStart']>[0] | undefined
    let message: Parameters<GameSession['onMessage']>[0] | undefined
    let change: Parameters<GameSession['onLocalSettings']>[0] | undefined
    let supply: ((files: Assets) => void) | undefined
    let pendingSettings: Settings | undefined
    port.onmessage = ({ data }: MessageEvent<Delivery>) => {
      if (data.type === 'init' && !session) {
        clearTimeout(timeout)
        let preparation = -1
        const rest = data.preparing ? new Promise<Assets>(resolve => { supply = resolve }) : undefined
        document.addEventListener('pointerlockchange', () => {
          port.postMessage({ type: 'capture', active: !!document.pointerLockElement })
        })
        session = {
          ...(data.spectator && { spectator: true }),
          selfId: data.selfId, match: data.match, localSettings: data.localSettings,
          onLocalSettings(fn) {
            change = fn
            // A game can still be preparing a scene when Preferences changes.
            if (pendingSettings) {
              const latest = pendingSettings
              pendingSettings = undefined
              fn(latest)
            }
          },
          async asset(pkg, path) {
            const blob = data.assets[pkg]?.get(path) ?? (await rest)?.[pkg]?.get(path)
            if (!blob) throw new Error(`Unknown ${pkg} asset: ${path}`)
            // A decoder may transfer the buffer to a worker. Blobs survive repeated reads.
            return blob.arrayBuffer()
          },
          progress(fraction) {
            if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return
            // A game may tick once per texture or shader. Send each percentage at most once.
            const percent = fraction === 1 ? 100 : Math.min(99, Math.floor((fraction + Number.EPSILON) * 100))
            if (percent <= preparation) return
            preparation = percent
            port.postMessage({ type: 'preparing', percent })
          },
          ready() { preparation = 100; port.postMessage({ type: 'ready' }) },
          failed(reason?: 'graphics') {
            preparation = 100
            // Some games use failed as an error handler. Never forward the error or event.
            port.postMessage(reason === 'graphics' ? { type: 'failed', reason } : { type: 'failed' })
          },
          input({ raw }) { port.postMessage({ type: 'input', raw }) },
          onStart: fn => { start = fn },
          send(value) {
            if (data.spectator) return
            // Games often reuse a large scratch buffer. Only copy the visible
            // bytes and keep the game's view attached for the next input.
            const payload = new Uint8Array(value)
            port.postMessage({ type: 'data', payload }, [payload.buffer])
          },
          onMessage: fn => { message = fn },
        }
        resolve(session)
      } else if (data.type === 'assets') supply?.(data.assets)
      else if (data.type === 'start') start?.()
      else if (data.type === 'data') message?.(data.sender, data.payload)
      else if (data.type === 'settings' && session) {
        session.localSettings = data.settings
        if (change) change(data.settings)
        else pendingSettings = data.settings
      }
    }
    // This outward request contains no credentials, player identity or game data.
    parent.postMessage(handshake, '*', [port2])
  })
}
