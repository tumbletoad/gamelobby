import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron'
import { shell } from 'electron'

/** Exact https links that may open in the system browser. */
const external = new Set<string>()

const mark = 'X-GameLobby-Owner'

const httpOrigin = (url: URL) => url.protocol.replace('ws', 'http') + '//' + url.host

/**
 * The page talks to its own lobby and, while joined, to one friend's WebSocket.
 * A document's Content-Security-Policy cannot change after it loads, so the policy admits
 * the WebSocket schemes and this request filter names the one host. It also binds the frame.
 */
export function guardSession(session: Session, ui: () => string, friend: () => string | null, localKey?: string) {
  const { webRequest } = session
  webRequest.onBeforeRequest(({ url: text, resourceType, initiatorOrigin }, done) => {
    const url = new URL(text)
    const origin = httpOrigin(url)
    const allowed = resourceType === 'webSocket'
      ? initiatorOrigin === ui() && url.pathname === '/ws' && (origin === ui() || origin === friend())
      : origin === ui() || ['data:', 'blob:', 'devtools:'].includes(url.protocol)
    done({ cancel: !allowed })
  })
  // The friend's server only accepts pages of its own origin. The own server learns which connection is this page's.
  webRequest.onBeforeSendHeaders({ urls: ['ws://*/*', 'wss://*/*'] }, ({ url, requestHeaders }, done) => {
    const target = new URL(url)
    const origin = httpOrigin(target)
    delete requestHeaders[mark]
    if (origin === friend()) requestHeaders.Origin = origin
    else if (localKey && origin === ui() && target.pathname === '/ws') requestHeaders[mark] = localKey
    done({ requestHeaders })
  })
  webRequest.onHeadersReceived({ urls: ['http://127.0.0.1/*'], types: ['mainFrame'] }, ({ responseHeaders = {} }, done) => {
    for (const [name, values] of Object.entries(responseHeaders)) {
      if (name.toLowerCase() !== 'content-security-policy') continue
      responseHeaders[name] = values.map(v => v.replace(/(^|;)(\s*connect-src [^;]*)/, '$1$2 ws: wss:'))
    }
    done({ responseHeaders })
  })

  const permitted = (permission: string) => permission === 'pointerLock' || permission === 'fullscreen'
  session.setPermissionRequestHandler((_, permission, done) => done(permitted(permission)))
  session.setPermissionCheckHandler((_, permission) => permitted(permission))
  session.setDevicePermissionHandler(() => false)
}

/** With options for it, the page may open one blank window by the name of the guide. Any other window is refused. */
export function guardContents(contents: WebContents, ui: () => string, guide?: () => BrowserWindowConstructorOptions | null) {
  // A second line behind the preload, which takes WebRTC away from the page and the game.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.on('will-frame-navigate', event => {
    const url = URL.parse(event.url)
    if (url?.origin !== ui() || (event.isMainFrame && url.pathname !== '/')) event.preventDefault()
  })
  contents.setWindowOpenHandler(({ url, frameName }) => {
    const options = url === 'about:blank' && frameName === 'gamelobby-guide' && guide?.()
    if (options) return { action: 'allow', overrideBrowserWindowOptions: options }
    if (external.has(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
}
