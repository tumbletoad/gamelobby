import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

/** One DER element. A certificate here never reaches 64 KB. */
function der(tag: number, ...parts: Uint8Array[]) {
  const body = Buffer.concat(parts)
  const n = body.length
  return Buffer.concat([Buffer.from([tag, ...(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255])]), body])
}

const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts)
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))
const time = (ms: number) => der(0x17, Buffer.from(new Date(ms).toISOString().slice(2, 19).replace(/\D/g, '') + 'Z'))
const pem = (label: string, body: Buffer) =>
  Buffer.from(`-----BEGIN ${label}-----\n${body.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${label}-----\n`)

/**
 * A fresh self-signed certificate for https://127.0.0.1, valid for one hour by default.
 * The full desktop test needs four hours for its last connection. Keep its key in the disposable folder.
 * Trust it with `ca: certificate` in one Node client, or by `spki` in one disposable browser.
 */
export async function disposableTLS(hours: 1 | 4 = 1) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const publicInfo = publicKey.export({ type: 'spki', format: 'der' })
  const algorithm = sequence(oid('2a8648ce3d040302')) // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('GameLobby disposable test')))))
  const loopback = sequence(oid('551d11'), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1]))))) // subjectAltName
  const now = Date.now()
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // X.509 version 3
    der(0x02, Buffer.from([1]), randomBytes(15)),
    algorithm, name, sequence(time(now - 60_000), time(now + hours * 3_600_000)), name, publicInfo,
    der(0xa3, sequence(loopback)))
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey))
  return {
    certificate: pem('CERTIFICATE', sequence(body, algorithm, signature)),
    privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    spki: createHash('sha256').update(publicInfo).digest('base64')
  }
}
