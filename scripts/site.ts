import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Route } from '../server/assets'

export const digest = (data: Uint8Array | string) => createHash('sha384').update(data).digest('base64')

/** Only files registered here can be served. The worker and simulation stay outside the site. */
export class Site {
  private routes = new Map<string, Route>()
  constructor(readonly out: string) {}

  async write(path: string, type: string, data: Uint8Array | string, hashes?: string[]) {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data
    const immutable = path.startsWith('/files/') || path.startsWith('/art/')
    if (this.routes.has(path)) {
      if (immutable) return
      throw new Error('Duplicate route ' + path)
    }
    const filename = digest(bytes).replaceAll('+', '-').replaceAll('/', '_')
    // Store one representation. Clients that cannot read gzip use the server's fallback.
    const compressed = bytes.byteLength > 1024 && !type.startsWith('image/')
      ? gzipSync(bytes) : null
    const gzip = !!compressed && compressed.byteLength * 1.05 < bytes.byteLength
    const stored = gzip ? compressed : bytes
    const file = 'site/' + filename + (gzip ? '.gz' : '')
    await mkdir(join(this.out, 'site'), { recursive: true })
    await writeFile(join(this.out, file), stored)
    this.routes.set(path, { file, type, gzip, immutable, hashes, bytes: bytes.byteLength, stored: stored.byteLength })
  }

  async finish() {
    // Let the cache discard obsolete versions without downloading other maps.
    const files = Array.from(this.routes.keys()).filter(path => path.startsWith('/files/'))
    await this.write('/files.json', 'application/json', JSON.stringify(files))
    await writeFile(join(this.out, 'routes.json'), JSON.stringify(Object.fromEntries(this.routes)))
  }
}
