import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { Catalog } from '../sdk/catalog'
import { createPublisher } from '../relay/publisher'
import { claimBuild } from '../shared/build'
import { serveSite } from './assets'
import { attachRooms } from './rooms'

const root = new URL('./', import.meta.url)
claimBuild(fileURLToPath(root), 'host')
const catalog: Catalog = JSON.parse(await readFile(new URL('catalog.json', root), 'utf8'))
const names = (process.env.GAMELOBBY_HOSTS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
const server = createServer(await serveSite(root, names))
// Keep modules independent. Only the worker for the selected game loads its code.
const authorities = new Map(catalog.games.map(({ id }, index) => [id, new URL('game-' + index + '.mjs', root)]))
const rooms = attachRooms(server, catalog, authorities, names)

// Only an Electron utility process has this private channel to its parent.
interface DesktopPort {
  postMessage(message: unknown): void
  on(event: 'message', receive: (event: { data: unknown }) => void): void
}
const parent = (process as NodeJS.Process & { parentPort?: DesktopPort }).parentPort

const host = process.env.HOST ?? (process.argv.includes('--lan') ? '0.0.0.0' : '127.0.0.1')
const port = Number(process.env.PORT ?? 4200)
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE'
    ? `EADDRINUSE: Port ${port} is already in use. Close the other host or set PORT to a free port.`
    : error.message)
  process.exitCode = 1
})
server.listen(port, host, () => {
  const address = server.address()
  if (!address || typeof address === 'string') return
  const names = host === '0.0.0.0'
    ? Object.values(networkInterfaces()).flatMap(list =>
        list?.filter(a => a.family === 'IPv4' && !a.internal).map(a => a.address) ?? [])
    : [host]
  if (!names.length) console.warn('No LAN address found. Check your network connection.')
  for (const name of names) {
    const authority = name.includes(':') ? '[' + name + ']' : name
    console.log('GameLobby  http://' + authority + ':' + address.port + '/')
  }
  if (parent) {
    // Install the receiver before the parent can reply to the listening notice.
    // Ordinary Node hosts have no publisher and take no Internet configuration.
    const publisher = createPublisher(rooms, catalog.revision, event => parent.postMessage(event))
    parent.on('message', ({ data }) => {
      if (!rooms.setupTimer(data)) publisher.receive(data)
    })
    server.once('close', () => publisher.close())
    parent.postMessage({ type: 'listening', port: address.port })
  }
})
