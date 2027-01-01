// GameLobby inserts this script in the sandbox. The response's CSP permits only
// the exact bytes of this bootstrap, the game core and the selected map.
{
  const { port1: loader, port2 } = new MessageChannel()
  let stopped = false
  const fail = () => {
    if (stopped) return
    stopped = true
    loader.postMessage('failed')
  }
  // Give the game a chance to handle an optional feature failing. Send the
  // lobby a single status, never an exception message or a stack trace.
  const unhandled = event => {
    // ResizeObserver reports deferred layout notifications as an ErrorEvent
    // without an exception. The browser will deliver them on a later frame.
    if (event instanceof ErrorEvent && event.error == null &&
        (event.message === 'ResizeObserver loop completed with undelivered notifications.' ||
         event.message === 'ResizeObserver loop limit exceeded')) return
    setTimeout(() => { if (!event.defaultPrevented) fail() }, 0)
  }
  loader.onmessage = ({ data: scripts }) => {
    loader.onmessage = null
    addEventListener('securitypolicyviolation', fail, { once: true })
    addEventListener('error', unhandled)
    addEventListener('unhandledrejection', unhandled)
    addEventListener('pagehide', fail, { once: true })
    for (const source of scripts) {
      const script = document.createElement('script')
      script.textContent = source
      document.body.append(script)
      script.remove()
    }
  }
  parent.postMessage('gamelobby:load:2', '*', [port2])
}
