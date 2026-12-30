// GameLobby inserts this script in the sandbox. The response's CSP permits only
// the exact bytes of this bootstrap, the game core and the selected map.
{
  const { port1: loader, port2 } = new MessageChannel()
  const fail = () => loader.postMessage('failed')
  loader.onmessage = ({ data: scripts }) => {
    loader.onmessage = null
    addEventListener('securitypolicyviolation', fail, { once: true })
    addEventListener('error', fail, { once: true })
    addEventListener('unhandledrejection', fail, { once: true })
    for (const source of scripts) {
      const script = document.createElement('script')
      script.textContent = source
      document.body.append(script)
      script.remove()
    }
  }
  parent.postMessage('gamelobby:load:2', '*', [port2])
}
