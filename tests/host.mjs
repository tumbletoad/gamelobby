import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'

/** Run the built server as a separate user would. Pick a port without racing other tests. */
export function host(out, address = '127.0.0.1', onMessage, probe = './packages/traffic.mjs', port = '0') {
  return start(out, address, port, { names: 'local-fixture.test', onMessage, probe })
}

// An author's test is always private to the computer that launched it.
// Ignore any LAN, port or extra host settings from an existing setup.
export async function localHost(out, verify = false) {
  const closures = []
  const service = await start(out, '127.0.0.1', '0', {
    names: '', forward: true, probe: './play/verify-worker.mjs',
    onMessage: verify ? message => closures.push(message) : undefined
  })
  return { ...service, closures }
}

async function start(out, address, port, { names, onMessage, probe, forward }) {
  const preload = ['--import', new URL('./host-lifetime.mjs', import.meta.url).href]
  if (onMessage) preload.push('--import', new URL(probe, import.meta.url).href)
  const service = spawn(process.execPath, [...preload, join(out, 'server.mjs')], {
    env: { ...process.env, HOST: address, PORT: port, GAMELOBBY_HOSTS: names },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc']
  })
  if (onMessage) service.on('message', onMessage)
  const exit = once(service, 'exit')
  let timer
  let stopping = false
  function close() {
    if (!stopping && service.exitCode === null && service.signalCode === null) {
      stopping = true
      // On Windows kill() bypasses the host's exit handlers and leaves its build locked.
      // Keep IPC open for in-flight reports. An already exiting host can close it first.
      if (service.connected) service.send('close-test-host', () => {})
      const fallback = setTimeout(() => {
        if (service.exitCode === null && service.signalCode === null) service.kill()
      }, 2000)
      fallback.unref()
      service.once('exit', () => clearTimeout(fallback))
    }
    return exit
  }
  try {
    const base = await Promise.race([
      new Promise((resolve, reject) => {
        let log = ''
        const ready = line => {
          log += line
          const match = log.match(/GameLobby\s+(http:\/\/\S+\/)\r?\n/)
          if (!match) return
          service.stdout.off('data', ready)
          if (forward) {
            const rest = log.slice(match.index + match[0].length)
            if (rest) process.stdout.write(rest)
            service.stdout.pipe(process.stdout, { end: false })
          } else service.stdout.resume()
          resolve(match[1])
        }
        service.stdout.on('data', ready)
        timer = setTimeout(() => reject(new Error('Host did not start')), 15_000)
      }),
      exit.then(([code]) => { throw new Error('Host exited with code ' + code) })
    ])
    return { base, close, exited: exit }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(timer)
  }
}
