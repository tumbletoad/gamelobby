import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once, EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import type { FromHost, InternetState } from '../../relay/messages.ts'
import { createPublisher } from '../../relay/publisher.ts'
import { listenRelay } from '../../relay/service.ts'
import { paired, parseAdmission, type GuestMessage } from '../../relay/wire.ts'
import { attachRooms } from '../../server/rooms.ts'
import { catalog, Client, service } from '../rooms/support.ts'
import { disposableTLS } from './tls.ts'

export const fresh = () => randomBytes(32).toString('base64url')
export const revision = 'r'.repeat(64)

export async function release(t: TestContext, shell = 'shell', app = 'script') {
  const parent = fileURLToPath(new URL('../../.audit/', import.meta.url))
  await mkdir(parent, { recursive: true })
  const folder = await mkdtemp(join(parent, 'network-relay-test-'))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 3 }))
  const routes: Record<string, unknown> = {}
  const manifest = JSON.stringify({ ...catalog, revision })
  for (const [path, name, type, content] of [
    ['/', 'shell', 'text/html', shell], ['/app.js', 'script', 'text/javascript', app],
    ['/app.css', 'style', 'text/css', ''], ['/catalog.json', 'catalog.json', 'application/json', manifest]
  ]) {
    const bytes = Buffer.byteLength(content)
    routes[path] = { file: name, bytes, stored: bytes, type, gzip: false, immutable: false }
    await writeFile(join(folder, name), content)
  }
  await writeFile(join(folder, 'routes.json'), JSON.stringify(routes))
  return pathToFileURL(folder + '/')
}

export async function setup(t: TestContext, root?: URL) {
  const site = root ?? await release(t)
  const localKey = fresh(), key = fresh()
  const tls = await disposableTLS()
  const relay = await listenRelay(site, { origin: 'https://127.0.0.1:0', bind: '127.0.0.1', key, ...tls })
  const { origin } = relay
  const ca = tls.certificate
  const direct = await service(t, undefined, (server, base, source) =>
    attachRooms(server, { ...base, revision }, source))
  const desktop = () => direct.connect('http://' + direct.host, revision, direct.host, localKey)
  const owner = await desktop()
  owner.send({ type: 'create', gameId: 'example', name: 'Owner' })
  const { code } = await owner.state('lobby')
  const open = { type: 'internet-open', code, playerId: owner.id }
  const enroll = { type: 'internet-setup', origin, key, localKey }

  function controller(build = revision, trust: Buffer | undefined = ca) {
    const output: FromHost[] = []
    const changes = new EventEmitter()
    let lastId = 0
    const pub = createPublisher(direct.rooms, build, message => {
      output.push(message)
      changes.emit('next')
    }, { ca: trust })
    t.after(() => pub.close())
    async function take(predicate: (message: FromHost) => boolean) {
      const signal = AbortSignal.timeout(6000)
      for (;;) {
        const index = output.findIndex(predicate)
        if (index >= 0) return output.splice(index, 1)[0]
        await once(changes, 'next', { signal })
      }
    }
    async function next(state: InternetState['state'], predicate = (_: InternetState) => true) {
      const message = await take(m => m.type === 'internet-state' && m.state.state === state && predicate(m.state))
      assert(message.type === 'internet-state')
      return message.state
    }
    async function invite() {
      const id = ++lastId
      pub.receive({ type: 'internet-link', id })
      const message = await take(m => m.type === 'internet-link' && m.id === id)
      assert(message.type === 'internet-link' && message.link && message.link.startsWith(origin + '/#guest='))
      return message.link.slice(origin.length + 8)
    }
    return { ...pub, next, invite, output }
  }

  function http(path: string, invite?: string, cookie?: string) {
    return new Promise<{ status: number; body: string; cookie?: string; relay?: string | string[] }>((resolve, reject) => {
      const req = request(origin + path, {
        ca, method: invite ? 'POST' : 'GET',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }
      }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode!, body,
          cookie: res.headers['set-cookie']?.[0].split(';')[0], relay: res.headers['x-gamelobby-relay'] }))
      })
      req.on('error', reject)
      req.end(invite && JSON.stringify({ invite, revision }))
    })
  }
  async function admit(invite: string) {
    const response = await http('/admit', invite)
    const result = parseAdmission(response.body)
    assert(result?.ok && result.code === code && response.cookie)
    return { ...result, cookie: response.cookie }
  }
  const guests = new Set<WebSocket>()
  async function guest(hello: GuestMessage, autoPong = true) {
    const socket = new WebSocket(origin.replace('https:', 'wss:') + '/guest?revision=' + revision, { origin, ca, autoPong })
    guests.add(socket)
    const signal = AbortSignal.timeout(6000)
    const first = once(socket, 'message', { signal })
    await once(socket, 'open', { signal })
    socket.send(JSON.stringify(hello))
    const [frame, binary] = await first
    assert(!binary && frame.toString() === paired)
    return new Client(socket)
  }
  t.after(async () => {
    for (const socket of guests) socket.terminate()
    await relay.close()
  })
  return { ...direct, relay, tls, origin, controller, desktop, owner, code, open, enroll, http, admit, guest }
}
