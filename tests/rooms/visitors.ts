import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { catalog, Client, service } from './support.ts'

/** One authenticated operator pipe per visitor, independent of the private invitation listener. */
export async function visitorPipes(t: TestContext) {
  const source = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(source, 'listening')
  const address = source.address()
  assert(address && typeof address === 'object')
  const pipes: WebSocket[] = []
  t.after(async () => {
    for (const socket of [...pipes, ...source.clients]) socket.terminate()
    await new Promise<void>(resolve => source.close(() => resolve()))
  })
  return async (name: string) => {
    const incoming = once(source, 'connection')
    const socket = new WebSocket('ws://127.0.0.1:' + address.port)
    pipes.push(socket)
    socket.on('error', () => socket.terminate())
    await once(socket, 'open')
    const [guest] = await incoming
    return { client: new Client(guest), arrival: { socket, name } }
  }
}

export async function dedicated(t: TestContext, mapId = 'solo') {
  const info = await service(t)
  const { connect, rooms, host } = info
  const key = randomBytes(32).toString('base64url')
  const desktop = () => connect('http://' + host, catalog.revision, host, key)
  const owner = await desktop()
  owner.send({ type: 'create', gameId: 'example', mapId, name: 'Owner' })
  const { code } = await owner.state('lobby')
  const offer = () => rooms.publicOffer(code, owner.id, key)
  return { ...info, owner, key, desktop, code, offer, pipe: await visitorPipes(t) }
}
