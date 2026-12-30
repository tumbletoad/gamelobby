import { app, utilityProcess, type UtilityProcess } from 'electron'
import { createServer } from 'node:net'

const startupLimit = 15_000

function free(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer().once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

async function pick(ports: number[]): Promise<number> {
  for (const port of ports) if (await free(port)) return port
  return 0
}

/** Keeps the lobby server alive. A restart reuses the port so an open page can reconnect. */
export function createLobby(entry: string, ports: number[], on: {
  /** A new server answers. It knows nothing of the one before. */
  started(): void
  ready(port: number): void
  failed(detail: string): void
  message(message: { type?: unknown }): void
}) {
  let port = 0
  let exits: number[] = []
  let child: UtilityProcess | undefined
  let running = false
  /** The last thing a server said about its trouble. It can arrive after the exit it explains. */
  let said = ''

  async function launch() {
    const wanted = port || await pick(ports)
    let log = ''
    let settled = false
    const server = child = utilityProcess.fork(entry, [], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(wanted) },
      serviceName: 'GameLobby server', stdio: 'pipe'
    })
    const timer = setTimeout(() => {
      give('The server did not start in time.')
      server.kill()
    }, startupLimit)

    function listening(bound: number) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      port = bound
      said = ''
      on.started()
      on.ready(port)
    }
    function give(detail: string) {
      settled = true
      running = false
      exits = []
      port = 0
      server.removeAllListeners('exit')
      clearTimeout(timer)
      on.failed(detail)
    }

    server.on('message', message => {
      if (message?.type !== 'listening') return void (message && on.message(message))
      if (Number.isInteger(message.port)) listening(message.port)
    })
    server.stdout?.on('data', chunk => {
      if (!app.isPackaged) process.stdout.write(chunk)
      const url = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(chunk))
      if (url) listening(Number(url[1]))
    })
    server.stderr?.on('data', chunk => {
      if (!app.isPackaged) process.stderr.write(chunk)
      said = log = (log + chunk).slice(-2000)
    })
    server.on('exit', code => {
      const now = Date.now()
      exits = [...exits.filter(at => at > now - 60_000), now]
      if (exits.length > 3) return give(said.trim() || `The server stopped with code ${code}.`)
      clearTimeout(timer)
      void launch()
    })
  }

  return {
    start() {
      if (port) return on.ready(port)
      if (running) return
      running = true
      said = ''
      void launch()
    },
    stop() {
      child?.removeAllListeners('exit')
      child?.kill()
    },
    post: (message: unknown) => child?.postMessage(message),
    port: () => port
  }
}
