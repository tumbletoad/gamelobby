import type { Command, DataEvent, Match, Settings } from '../shared/protocol'
import { inputLimit, loadingIdleMs, loadingLimitMs } from '../shared/protocol'
import { handshake, type Assets } from '../sdk/connect'
import { playURL } from '../shared/package'
import { download, VerificationError } from './packages'
import { holdScale } from './scale'

/** A local hint for the player. The party only learns who could not load. */
export type LoadFailure = 'download' | 'verification' | 'timeout' | 'startup' | 'graphics'

interface FrameOptions {
  title?: string
  spectator?: boolean
  onReady?: () => void
  onStarted?: () => void
  onProgress?: (fraction: number) => void
  onPreparation?: (fraction: number) => void
  onLoadFailure?: (reason: LoadFailure) => void
  onInterrupted?: (reason: LoadFailure) => void
  onInput?: (raw: boolean) => void
}

/** Gives the keyboard to the game, from any button that had it. Open Preferences and a question come first. */
export function focusGame() {
  const at = document.activeElement, sheet = document.querySelector<HTMLElement>('.sheet')
  if (at?.matches('iframe, .asking') || sheet?.contains(at)) return
  ;(sheet ?? document.querySelector('iframe'))?.focus({ preventScroll: true })
}

export function mountGame(match: Match, selfId: string, send: (msg: Command) => void,
    localSettings: Settings, options: FrameOptions = {}) {
  const route = playURL(match.gameId, match.mapId)
  const frame = document.createElement('iframe')
  const app = document.getElementById('app')!
  frame.title = options.title ?? 'Game'
  frame.sandbox.add('allow-scripts', 'allow-pointer-lock')
  frame.referrerPolicy = 'no-referrer'
  frame.src = route
  frame.style.cssText = 'position:fixed;left:0;width:calc(100% - var(--beside, 0px));border:0;background:#101316'
  function capture(engaged: boolean) {
    app.hidden = engaged
    frame.style.top = engaged ? '0' : 'var(--bar)'
    frame.style.height = engaged ? '100%' : 'calc(100% - var(--bar))'
    // A game can prevent the default mouse-down action. Browsers then grant
    // pointer lock without moving keyboard focus out of the parent document.
    if (engaged) frame.focus({ preventScroll: true })
  }
  capture(false)

  const matchId = match.id
  const spectator = options.spectator === true
  const loading = new AbortController()
  let loader: MessagePort | undefined
  let port: MessagePort | undefined
  let assets: Assets | undefined
  let prepared = false
  let verified = false
  let ready = false
  let playing = false
  let started = false
  let failure: LoadFailure | undefined
  let lastReport = performance.now()
  let preparation = -1
  let nextPreparation = 0
  let pending: ReturnType<typeof setTimeout> | undefined
  const timeout = () => fail('timeout')
  let idle = setTimeout(timeout, loadingIdleMs)
  const limit = setTimeout(timeout, loadingLimitMs)

  function advanced() {
    clearTimeout(idle)
    idle = setTimeout(timeout, loadingIdleMs)
  }

  function progress(fraction: number) {
    if (loading.signal.aborted || ready) return
    advanced()
    options.onProgress?.(fraction)
    const now = performance.now()
    if (!spectator && (now - lastReport >= 2000 || fraction === 1)) {
      lastReport = now
      send({ type: 'progress', matchId, percent: Math.round(fraction * 100) })
    }
  }

  function publish() {
    pending = undefined
    if (prepared || loading.signal.aborted) return
    nextPreparation = performance.now() + 1000
    send({ type: 'preparing', matchId, percent: preparation })
  }

  // With loadLast a scene may be half built while files are still arriving.
  // Show the latest local measurement only once everything has been verified.
  function showPreparation() {
    if (!verified || prepared || preparation < 0 || loading.signal.aborted) return
    advanced()
    options.onPreparation?.(preparation / 100)
    if (spectator || pending !== undefined) return
    const wait = nextPreparation - performance.now()
    if (wait <= 0) publish()
    else pending = setTimeout(publish, wait)
  }

  function stopTimers() {
    clearTimeout(pending)
    clearTimeout(idle)
    clearTimeout(limit)
  }

  function dispose() {
    if (loading.signal.aborted) return
    loading.abort()
    stopTimers()
    window.removeEventListener('message', accept)
    loader?.close()
    port?.close()
    assets = undefined
    frame.remove()
    app.hidden = false
    release()
  }
  function fail(reason: LoadFailure = 'startup') {
    if (loading.signal.aborted) return
    failure = reason
    dispose()
    // A client losing its GPU after the start must not end the other players' round.
    if (spectator && started) send({ type: 'watching', matchId, active: false })
    if (started || spectator) options.onInterrupted?.(reason)
    else {
      options.onLoadFailure?.(reason)
      send({ type: 'failed', matchId })
    }
  }
  function admit() {
    if (ready || !prepared || !verified || loading.signal.aborted) return
    ready = true
    stopTimers()
    options.onReady?.()
    if (!spectator) send({ type: 'ready', matchId })
    // A spectator can join a game already in progress, or prepare more
    // slowly than the players. Wait for verification and local readiness.
    else if (playing) start()
  }
  function receive({ data }: MessageEvent) {
    if (loading.signal.aborted || !data || typeof data !== 'object') return
    if (started && data.type === 'capture') capture(data.active === true)
    else if (data.type === 'input' && typeof data.raw === 'boolean') options.onInput?.(data.raw)
    else if (data.type === 'failed') fail(data.reason === 'graphics' ? 'graphics' : 'startup')
    else if (data.type === 'preparing' && !prepared) {
      const percent = data.percent
      if (!Number.isInteger(percent) || percent <= preparation || percent > 100) return
      preparation = percent
      showPreparation()
    } else if (data.type === 'ready' && !ready) {
      prepared = true
      admit()
    } else if (!spectator && started && data.type === 'data' && data.payload instanceof Uint8Array &&
        data.payload.byteLength > 0 && data.payload.byteLength <= inputLimit) {
      send({ type: 'data', matchId, payload: data.payload })
    }
  }

  // Both the bootstrap and SDK prove they are in this exact opaque frame. The
  // first port can only load two scripts. Only the second carries match data.
  function accept(event: MessageEvent) {
    if (event.source !== frame.contentWindow || event.origin !== 'null' || event.ports.length !== 1) return
    if (event.data === 'gamelobby:load:2' && !loader) {
      loader = event.ports[0]
      loader.onmessage = () => fail()
      const open = (scripts: string[], files: Assets) => {
        assets = files
        loader?.postMessage(scripts)
      }
      void download(match, loading.signal, progress, open).then(result => {
        if (loading.signal.aborted) return
        verified = true
        showPreparation()
        // Before the SDK connects, the original maps still receive every verified file.
        if (!result.extra) open(result.scripts, result.assets)
        else port?.postMessage({ type: 'assets', assets: result.extra })
        admit()
      }, error => fail(error instanceof VerificationError ? 'verification' : 'download')).catch(() => fail())
    } else if (event.data === handshake && assets && !port) {
      port = event.ports[0]
      port.onmessage = receive
      port.postMessage({ type: 'init', match, selfId, localSettings, assets,
        ...(spectator && { spectator: true }), ...(!verified && { preparing: true }) })
      assets = undefined
      window.removeEventListener('message', accept)
    }
  }
  window.addEventListener('message', accept)
  const release = holdScale()
  document.body.append(frame)

  function start() {
    playing = true
    if (started || !ready) return
    // A player failure can cross a start notice. The party is already
    // playing and this device needs the same explanation as a later failure.
    if (failure && !spectator) {
      started = true
      options.onInterrupted?.(failure)
      return
    }
    if (loading.signal.aborted) return
    started = true
    options.onStarted?.()
    port?.postMessage({ type: 'start' })
    if (spectator) send({ type: 'watching', matchId, active: true })
    // Under the guide this does nothing. The game gets it when the guide is gone.
    focusGame()
  }

  return {
    matchId,
    start,
    setLocalSettings(settings: Settings) {
      if (loading.signal.aborted) return
      localSettings = settings
      port?.postMessage({ type: 'settings', settings })
    },
    deliver(msg: DataEvent) {
      if (!started || loading.signal.aborted || msg.matchId !== matchId) return
      // Remove the transport header. Every game sees its own complete ArrayBuffer.
      const payload = new Uint8Array(msg.payload)
      port?.postMessage({ ...msg, payload }, [payload.buffer])
    },
    dispose
  }
}
