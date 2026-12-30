import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'

/** Run the built server as a separate user would. Pick a port without racing other tests. */
export async function host(out, address = '127.0.0.1', onFile) {
  const preload = onFile ? ['--import', new URL('./packages/traffic.mjs', import.meta.url).href] : []
  const service = spawn(process.execPath, [...preload, join(out, 'server.mjs')], {
    env: { ...process.env, HOST: address, PORT: '0', GAMELOBBY_HOSTS: 'local-fixture.test' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', ...(onFile ? ['ipc'] : [])]
  })
  if (onFile) service.on('message', onFile)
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
