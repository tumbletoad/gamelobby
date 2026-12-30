import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { WebSocket } from 'ws'
import type { FromHost } from '../../relay/messages.ts'
import { listenRelay } from '../../relay/service.ts'
import { Client } from '../rooms/support.ts'
import { fresh, release, revision } from './support.ts'
import { disposableTLS } from './tls.ts'
import { utilityForTest } from './utility.ts'

test('the bundled utility authenticates the marked owner even when desktop setup arrives after creation', async t => {
  const root = await release(t)
  const tls = await disposableTLS()
  const key = fresh(), localKey = fresh()
  const { origin, close } = await listenRelay(root, { ...tls, key, origin: 'https://127.0.0.1:0', bind: '127.0.0.1' })
  t.after(close)
  const entry = await utilityForTest(fileURLToPath(root), tls.certificate)
  // Adapt just Electron's private message port to Node. Use the real server
  // entry and its real outbound TLS client with a per-test public certificate.
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    process.parentPort = {
      postMessage: value => parentPort.postMessage(value),
      on: (name, receive) => parentPort.on(name, data => receive({ data }))
    }
    import(workerData)
  `, {
    eval: true, execArgv: [], env: { HOST: '127.0.0.1', PORT: '0' }, workerData: pathToFileURL(entry).href,
    stdout: true, stderr: true
  })
  t.after(async () => { await worker.terminate() })
  const signal = AbortSignal.timeout(8000)
  const [notice] = await once(worker, 'message', { signal })
  assert(notice.type === 'listening' && Number.isInteger(notice.port))
  const host = '127.0.0.1:' + notice.port
  const socket = new WebSocket('ws://' + host + '/ws?revision=' + revision, {
    origin: 'http://' + host, headers: { 'X-GameLobby-Owner': localKey }
  })
  t.after(() => socket.terminate())
  const owner = new Client(socket)
  await once(socket, 'open', { signal })
  owner.send({ type: 'create', name: 'Owner' })
  const { code } = await owner.state('lobby')
  const ask = { type: 'internet-open', code, playerId: owner.id }
  const receive = async () => (await once(worker, 'message', { signal }))[0] as FromHost
  worker.postMessage(ask)
  const refused = await receive()
  assert(refused.type === 'internet-state' && refused.state.error === 'refused')
  worker.postMessage({ type: 'internet-setup', origin, key, localKey })
  worker.postMessage(ask)
  for (const stage of ['connecting', 'on']) {
    const message = await receive()
    assert(message.type === 'internet-state' && message.state.state === stage)
    const serialized = JSON.stringify(message)
    assert(!serialized.includes(key) && !serialized.includes(localKey) && !serialized.includes(owner.token))
  }
  worker.postMessage({ type: 'internet-close' })
  const stopped = await receive()
  assert(stopped.type === 'internet-state' && stopped.state.state === 'off')
})
