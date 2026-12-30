import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { Catalog } from '../sdk/catalog'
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
attachRooms(server, catalog, authorities, names)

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
  // Electron's utility process receives the actual port even when the OS chose it.
  const runtime = process as NodeJS.Process & { parentPort?: { postMessage(message: unknown): void } }
  runtime.parentPort?.postMessage({ type: 'listening', port: address.port })
})
