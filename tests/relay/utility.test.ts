import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { WebSocket } from 'ws'
import type { FromHost } from '../../relay/messages.ts'
import { listenRelay } from '../../relay/service.ts'
import { bundleNode } from '../../scripts/stage.ts'
import { matchHeader, readPacket, snapshotLimit } from '../../shared/protocol.ts'
import { Client, play } from '../rooms/support.ts'
import { fresh, release, revision } from './support.ts'
import { disposableTLS } from './tls.ts'
import { utilityForTest } from './utility.ts'

test('the bundled utility keeps timer setup independent of internet publication', async t => {
  const root = await release(t)
  const tls = await disposableTLS()
  const key = fresh(), localKey = fresh()
  const { origin, close } = await listenRelay(root, { ...tls, key, origin: 'https://127.0.0.1:0', bind: '127.0.0.1' })
  t.after(close)
  const entry = await utilityForTest(fileURLToPath(root), tls.certificate)
  const receipt = { size: 4132, digest: 'c'.repeat(64) }
  // Inspect the boundary without launching a helper or changing the production worker.
  await writeFile(new URL('actual-worker.mjs', root), (await bundleNode()).worker)
  await writeFile(new URL('worker.mjs', root), `
    import { workerData } from 'node:worker_threads'
    import { isDeepStrictEqual } from 'node:util'
    globalThis.status = workerData.timer === undefined ? 0 :
      isDeepStrictEqual(workerData.timer, ${JSON.stringify(receipt)}) ? 1 : 2
    if (JSON.stringify(workerData).includes('${localKey}')) throw Error('Marker crossed the worker boundary')
    await import('./actual-worker.mjs')
  `)
  await writeFile(new URL('game-0.mjs', root), `
    import { workerData } from 'node:worker_threads'
    export function createAuthority(match, out) {
      if (workerData.timer || JSON.stringify(match).includes('${receipt.digest}')) throw Error('Receipt reached game')
      return { tickRate: 120, input() {}, tick(n) {
        if (n === 1) out.send(Uint8Array.of(globalThis.status))
      } }
    }
  `)

  for (const order of [[], ['timer'], ['internet'], ['timer', 'internet'], ['internet', 'timer']]) {
    await t.test(order.join(' then ') || 'neither', async t => {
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
      async function create(marker?: string) {
        const socket = new WebSocket('ws://' + host + '/ws?revision=' + revision, {
          origin: 'http://' + host, headers: marker ? { 'X-GameLobby-Owner': marker } : {}
        })
        t.after(() => socket.terminate())
        const client = new Client(socket)
        await once(socket, 'open', { signal })
        client.send({ type: 'create', gameId: 'example', name: 'Owner' })
        const { code } = await client.state('lobby')
        return { client, code }
      }
      async function check(client: Client, expected: boolean) {
        const match = await play([client])
        const frame = await client.next()
        assert(frame instanceof Uint8Array)
        const data = readPacket(matchHeader(match), frame, snapshotLimit)
        assert.deepEqual(data && [...data], [Number(expected)])
        client.send({ type: 'return' })
        await client.state('lobby')
      }
      const { client: owner, code } = await create(localKey)
      const ask = { type: 'internet-open', code, playerId: owner.id }
      const receive = async () => (await once(worker, 'message', { signal }))[0] as FromHost
      // Setup may arrive after the owner has made the room. No setup envelope
      // can authorize another feature, even if it includes the other fields.
      const timer = { type: 'timer-setup', ...receipt, localKey }
      worker.postMessage({ ...timer, origin, key })
      worker.postMessage(ask)
      const refused = await receive()
      assert(refused.type === 'internet-state' && refused.state.error === 'refused')
      for (const feature of order) {
        if (feature === 'internet') worker.postMessage({ type: 'internet-setup', origin, key, localKey })
        else {
          worker.postMessage(timer)
          worker.postMessage({ ...timer, localKey: fresh() })
        }
      }
      worker.postMessage(ask)
      if (order.includes('internet')) {
        for (const stage of ['connecting', 'on']) {
          const message = await receive()
          assert(message.type === 'internet-state' && message.state.state === stage)
          const serialized = JSON.stringify(message)
          assert(!serialized.includes(key) && !serialized.includes(localKey) && !serialized.includes(owner.token))
        }
        worker.postMessage({ type: 'internet-close' })
        const stopped = await receive()
        assert(stopped.type === 'internet-state' && stopped.state.state === 'off')
      } else {
        const denied = await receive()
        assert(denied.type === 'internet-state' && denied.state.error === 'refused')
      }
      await check(owner, order.includes('timer'))
      if (order.includes('timer')) {
        await check((await create()).client, false)
        await check((await create(fresh())).client, false)
      }
    })
  }
})
