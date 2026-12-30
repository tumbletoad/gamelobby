import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'

/** Run the built server as a separate user would. Pick a port without racing other tests. */
export async function host(out, address = '127.0.0.1', onMessage, probe = './packages/traffic.mjs', port = '0') {
  const preload = ['--import', new URL('./host-lifetime.mjs', import.meta.url).href]
  if (onMessage) preload.push('--import', new URL(probe, import.meta.url).href)
  const service = spawn(process.execPath, [...preload, join(out, 'server.mjs')], {
    env: { ...process.env, HOST: address, PORT: port, GAMELOBBY_HOSTS: 'local-fixture.test' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc']
  })
  if (onMessage) service.on('message', onMessage)
  const exit = once(service, 'exit')
  let timer
  function close() {
    if (service.exitCode === null && !service.killed) service.kill()
    return exit
  }
  try {
    const base = await Promise.race([
      new Promise((resolve, reject) => {
        let log = ''
        service.stdout.on('data', line => {
          log += line
          const match = log.match(/GameLobby\s+(http:\/\/\S+\/)\r?\n/)
          if (match) resolve(match[1])
        })
        timer = setTimeout(() => reject(new Error('Host did not start')), 15_000)
      }),
      exit.then(([code]) => { throw new Error('Host exited with code ' + code) })
    ])
    return { base, close }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(timer)
  }
}
