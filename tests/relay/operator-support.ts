import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { Agent, request } from 'node:https'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { WebSocket, type ClientOptions } from 'ws'
import { listenRelay } from '../../relay/service.ts'
import {
  paired, parseAdmission, parseOperator, type AdmissionReply, type OperatorMessage, type PublisherMessage
} from '../../relay/wire.ts'
import { Site } from '../../scripts/site.ts'
import { disposableTLS } from './tls.ts'

export const revision = 'r'.repeat(64)
export const party = 'ABCDEFGH'
export const large = '/files/large'
const { certificate, privateKey } = await disposableTLS()
export const tls = { certificate, privateKey }
export const random = () => randomBytes(32).toString('base64url')
// A message type can share its shape with another one, such as busy and expired.
type Heard<T, M = OperatorMessage> = M extends { type: infer K } ? T extends K ? M : never : never
const soon = () => ({ signal: AbortSignal.timeout(4000) })

/** A tiny release under .audit, with a host module beside it that must stay private. */
export async function release(t: TestContext, seats = 4) {
  await mkdir('.audit/network-operator', { recursive: true })
  const root = await mkdtemp(resolve('.audit/network-operator/release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const site = new Site(root)
  const catalog = JSON.stringify({ protocolVersion: 2, revision, games: [{ id: 'example', maps: [{ id: 'solo', maxPlayers: seats }] }] })
  await site.write('/', 'text/html', '<!doctype html><title>Fixture</title>')
  await site.write('/app.js', 'text/javascript', '"fixture"')
  await site.write('/app.css', 'text/css', 'body{}')
  await site.write('/catalog.json', 'application/json', catalog)
  await site.write('/play/example/solo/', 'text/html', '<!doctype html><title>Game</title>', ['A'.repeat(64)])
  await site.write(large, 'application/octet-stream', randomBytes(6_000_000))
  await site.finish()
  await writeFile(join(root, 'catalog.json'), catalog)
  await writeFile(join(root, 'game-0.mjs'), 'private')
  return pathToFileURL(root + '/')
}

/** One end of a socket. Keeps what arrived until a test asks for it. */
export class Stream {
  readonly inbox: { data: Buffer; binary: boolean }[] = []
  readonly pings: Buffer[] = []
  readonly pongs: Buffer[] = []
  code?: number
  private readonly changed = new EventEmitter()
  constructor(readonly socket: WebSocket) {
    socket.on('error', () => {})
    socket.on('message', (data, binary) => {
      this.inbox.push({ data: data as Buffer, binary })
      this.changed.emit('change')
    })
    socket.on('ping', data => this.pings.push(data))
    socket.on('pong', data => this.pongs.push(data))
    socket.on('close', code => {
      this.code = code
      this.changed.emit('change')
    })
  }
  async next() {
    while (!this.inbox.length) {
      assert.equal(this.code, undefined, 'Closed while waiting for a message')
      await once(this.changed, 'change', soon())
    }
    return this.inbox.shift()!
  }
  async text() {
    const { data, binary } = await this.next()
    assert(!binary)
    return data.toString()
  }
  async closed() {
    if (this.code === undefined) await once(this.socket, 'close', soon())
    return this.code
  }
  send(data: string | Uint8Array) { this.socket.send(data) }
}

export class Desktop extends Stream {
  constructor(socket: WebSocket, private readonly dialer: (path: string, options: ClientOptions) => Promise<Stream>) { super(socket) }
  tell(message: PublisherMessage) { this.send(JSON.stringify(message)) }
  async hear<T extends OperatorMessage['type']>(type: T) {
    const message = parseOperator(await this.text())
    assert(message)
    assert.equal(message.type, type)
    return message as Heard<T>
  }
  async offer(slot = random()) {
    this.tell({ type: 'offer', slot })
    const offered = await this.hear('offered')
    assert.equal(offered.slot, slot)
    return offered
  }
  /** Settles everything the operator already received from this desktop. */
  async settled() {
    const heard = once(this.socket, 'pong', soon())
    this.socket.ping()
    await heard
  }
  dial(pair: string, options: ClientOptions = {}) {
    return this.dialer('/pipe', { ...options, headers: { Authorization: 'Bearer ' + pair, ...options.headers } })
  }
}

export async function relay(t: TestContext, seats?: number) {
  const root = await release(t, seats)
  const key = random()
  const service = await listenRelay(root, { origin: 'https://127.0.0.1:0', bind: '127.0.0.1', key, ...tls })
  const { origin } = service
  const agent = new Agent({ ca: certificate, keepAlive: true, maxSockets: 16 })
  const sockets: WebSocket[] = []
  t.after(async () => {
    t.mock.timers.reset()
    for (const socket of sockets) socket.terminate()
    agent.destroy()
    await service.close()
  })

  async function open(path: string, options: ClientOptions = {}) {
    const socket = new WebSocket(origin.replace('https', 'wss') + path, { ca: certificate, perMessageDeflate: false, ...options })
    sockets.push(socket)
    const stream = new Stream(socket)
    await once(socket, 'open', soon())
    return stream
  }

  /** The status of a refused upgrade. */
  async function refused(path: string, options: ClientOptions = {}) {
    const socket = new WebSocket(origin.replace('https', 'wss') + path, { ca: certificate, ...options })
    sockets.push(socket)
    const [problem] = await once(socket, 'error', soon()).catch(problem => [problem])
    return Number(/Unexpected server response: (\d+)/.exec(String(problem))?.[1])
  }

  async function desktop(options: ClientOptions = {}) {
    const { socket } = await open('/publish', { ...options, headers: { Authorization: 'Bearer ' + key, ...options.headers } })
    return new Desktop(socket, open)
  }

  async function publish(options?: ClientOptions) {
    const host = await desktop(options)
    host.tell({ type: 'publish', code: party, revision })
    await host.hear('live')
    return host
  }

  async function http(path: string, { method = 'GET', headers = {}, body }: {
    method?: string; headers?: Record<string, string>; body?: string
  } = {}) {
    // Check the certificate for the address, also when a test sends another Host.
    const req = request(origin, { agent, method, path, headers, servername: '' })
    req.end(body)
    const [res] = await once(req, 'response', soon())
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk)
    return { status: res.statusCode as number, headers: res.headers as IncomingHttpHeaders, body: Buffer.concat(chunks) }
  }

  async function redeem(invite: string) {
    const { status, headers, body } = await http('/admit', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ invite, revision })
    })
    const reply = parseAdmission(body.toString())
    assert(reply)
    return { status, reply, cookie: headers['set-cookie']?.[0] ?? '' }
  }

  async function admit(invite: string) {
    const { status, reply, cookie } = await redeem(invite)
    assert.equal(status, 200)
    assert(reply.ok)
    return { ...reply, cookie: cookie.split(';')[0] }
  }

  const visit = (options: ClientOptions = {}) => open('/guest?revision=' + revision, { origin, ...options })
  async function greet(message: { ticket: string } | { key: string }, options?: ClientOptions) {
    const guest = await visit(options)
    guest.send(JSON.stringify('ticket' in message
      ? { type: 'ticket', ticket: message.ticket } : { type: 'resume', key: message.key }))
    return guest
  }

  /** Brings one more guest as far as an open pipe. The desktop has not given a seat yet. */
  async function join(host: Desktop, options?: ClientOptions) {
    const { slot, invite } = await host.offer()
    const pass = await admit(invite)
    const guest = await greet(pass, options)
    const { pair, resume } = await host.hear('pair')
    assert.equal(resume, false)
    const pipe = await host.dial(pair)
    assert.equal(await guest.text(), paired)
    return { slot, invite, pass, guest, pair, pipe }
  }

  async function seat(host: Desktop, options?: ClientOptions) {
    const joined = await join(host, options)
    host.tell({ type: 'seated', slot: joined.slot, pair: joined.pair })
    await host.settled()
    return joined
  }

  return { ...service, root, key, agent, open, refused, desktop, publish, http, redeem, admit, visit, greet, join, seat }
}

export function reason(reply: AdmissionReply) {
  return reply.ok ? 'ok' : reply.reason
}
