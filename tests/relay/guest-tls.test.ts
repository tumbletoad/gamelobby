import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { connect, createServer } from 'node:tls'
import { disposableTLS } from './tls'

test('a disposable certificate serves 127.0.0.1 to the client that was given it', async t => {
  const own = await disposableTLS()
  const other = await disposableTLS()
  const server = createServer({ cert: own.certificate, key: own.privateKey }, socket => {
    socket.on('error', () => {})
    socket.end()
  }).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo

  async function handshake(ca?: Buffer, servername?: string) {
    const socket = connect({ host: '127.0.0.1', port, ca, ...(servername && { servername }) })
    try {
      await once(socket, 'secureConnect')
      return socket.getPeerX509Certificate()!
    } finally {
      socket.destroy()
    }
  }

  const seen = await handshake(own.certificate)
  const key = seen.publicKey.export({ type: 'spki', format: 'der' })
  assert.equal(createHash('sha256').update(key).digest('base64'), own.spki)
  assert.ok(seen.verify(seen.publicKey))
  assert.equal(seen.subjectAltName, 'IP Address:127.0.0.1')
  assert.equal(seen.ca, false)
  assert.ok(Date.parse(seen.validTo) - Date.now() <= 3_600_000)

  await assert.rejects(handshake(), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  await assert.rejects(handshake(other.certificate), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  await assert.rejects(handshake(own.certificate, 'localhost'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })

  assert.notEqual(other.spki, own.spki)
  assert.notEqual(new X509Certificate(other.certificate).serialNumber, seen.serialNumber)
})
