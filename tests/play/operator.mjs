// Start the operator as distributed. Its configuration and TLS files live
// outside the release. All are disposable and the only listener is loopback.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'

export async function startOperator(work, folder, key, certificate, privateKey) {
  const bind = '127.0.0.1'
  const certificateFile = join(work, 'certificate.pem')
  const privateKeyFile = join(work, 'private.pem')
  const settings = join(work, 'operator.json')
  const file = { mode: 0o600, flag: 'wx' }
  const reservation = createServer(socket => socket.destroy())
  reservation.listen(0, bind)
  await once(reservation, 'listening')
  const origin = 'https://' + bind + ':' + reservation.address().port
  try {
    await writeFile(certificateFile, certificate, file)
    await writeFile(privateKeyFile, privateKey, file)
    await writeFile(settings, JSON.stringify({ origin, bind, key, certificateFile, privateKeyFile }), file)
  } finally {
    await new Promise(resolve => reservation.close(resolve))
  }

  const child = spawn(process.execPath, [join(folder, 'relay.mjs'), settings], {
    cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  })
  const finished = once(child, 'exit')
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await finished
  }
  try {
    const signal = AbortSignal.timeout(12_000)
    const stopped = finished.then(() => { throw new Error('The local operator did not start.') })
    let response = ''
    while (!response.includes('\n')) {
      const [part] = await Promise.race([once(child.stdout, 'data', { signal }), stopped])
      response += part
      assert.ok(response.length < 512)
    }
    assert.ok(response.trim() === 'GameLobby relay  ' + origin + '/', 'Unexpected relay startup')
    return { origin, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
