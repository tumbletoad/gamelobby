import { connect, createServer, type Server } from 'node:net'
import { networkInterfaces } from 'node:os'
import { pipeline } from 'node:stream'
import type { Sharing } from '../bridge.ts'
import { lanNetworks } from '../../shared/addresses.ts'
import { reach } from './networks.ts'

/** Forwards TCP from the network to the loopback lobby. Open connections outlive the listener. */
export function createSharing(host: string, port: number, target: () => number, changed: (s: Sharing) => void) {
  let listener: Server | null = null
  let state: Sharing = { on: false, addresses: [], port: null, error: null }
  let turn = Promise.resolve(state)
  let watch: NodeJS.Timeout | undefined

  function update(next: Sharing) {
    if (JSON.stringify(next) !== JSON.stringify(state)) changed(state = next)
    return state
  }

  async function open(): Promise<Sharing> {
    const server = createServer({ allowHalfOpen: true, noDelay: true }, client => {
      const upstream = connect({ port: target(), host: '127.0.0.1', allowHalfOpen: true, noDelay: true })
      pipeline(client, upstream, client, () => {})
    })
    server.maxConnections = 512
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject).listen(port, host, resolve)
      })
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException
      return update({ on: false, addresses: [], port: null,
        error: code === 'EADDRINUSE' ? `Port ${port} is already in use by another program.` : message })
    }
    listener = server
    const bound = server.address()
    // Even when the OS picked the port, existing pages need the same origin when sharing resumes.
    if (bound && typeof bound === 'object') port = bound.port
    const live = () => update({ on: true, ...reach(host, lanNetworks(networkInterfaces())),
      port, error: null })
    // Networks come and go. Keep the invitation the page shows current.
    watch = setInterval(live, 5000)
    return live()
  }

  function close(): Sharing {
    clearInterval(watch)
    listener?.close()
    listener = null
    return update({ on: false, addresses: [], port: null, error: null })
  }

  return {
    state: () => state,
    set: (on: boolean) => turn = turn.then(() => on === !!listener ? state : on ? open() : close())
  }
}
