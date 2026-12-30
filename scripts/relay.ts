import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { protocolVersion, packageLimit, type Catalog } from '../sdk/catalog'
import type { Route } from '../server/assets'
import { claimBuild } from '../shared/build'
import { digest } from './site'
import { applicationStamp, bundleNode } from './stage'

async function read(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > packageLimit) throw new Error('Invalid release file: ' + path)
  return readFile(path)
}

/**
 * Export only the page and files referenced by the approved release. Do not copy
 * the host, worker, simulation modules, unlisted files or operator configuration.
 */
export async function exportSite(out: string, dist: string) {
  const release = claimBuild(dist, 'host')
  try {
    await mkdir(out, { recursive: true })
    if (!(await lstat(out)).isDirectory() || (await readdir(out)).length) {
      throw new Error('A relay release needs a new, empty directory')
    }
    const manifest = await read(join(dist, 'catalog.json'))
    const catalog: Catalog = JSON.parse(manifest.toString('utf8'))
    if (catalog.protocolVersion !== protocolVersion || !/^[\w-]{64}$/.test(catalog.revision)) {
      throw new Error('Rebuild GameLobby before packaging the relay')
    }
    const table = await read(join(dist, 'routes.json'))
    const routes: Record<string, Route> = JSON.parse(table.toString('utf8'))
    if (!(await lstat(join(dist, 'site'))).isDirectory()) throw new Error('Expected a local site directory')
    for (const path of ['/', '/app.js', '/app.css', '/catalog.json', '/cores.json', '/files.json']) {
      if (!Object.hasOwn(routes, path)) throw new Error('Incomplete release: ' + path)
    }
    await mkdir(join(out, 'site'))
    const written = new Set<string>()
    for (const [path, route] of Object.entries(routes)) {
      if (!/^site\/[\w-]{64}(?:\.gz)?$/.test(route.file) ||
          !Number.isSafeInteger(route.bytes) || route.bytes < 0 || route.bytes > packageLimit) {
        throw new Error('Invalid release route: ' + path)
      }
      const raw = await read(join(dist, route.file))
      const bytes = route.gzip ? gunzipSync(raw, { maxOutputLength: Math.max(1, route.bytes) }) : raw
      const hash = digest(bytes).replaceAll('+', '-').replaceAll('/', '_')
      if (raw.length !== route.stored || bytes.length !== route.bytes ||
          route.file !== 'site/' + hash + (route.gzip ? '.gz' : '')) throw new Error('Damaged release file: ' + path)
      if (path === '/catalog.json' && !manifest.equals(bytes)) throw new Error('Different catalogs in release')
      if (path === '/app.js' && !bytes.toString('utf8').startsWith(applicationStamp(catalog.revision))) {
        throw new Error('Different lobby script in release')
      }
      if (written.has(route.file)) continue
      await writeFile(join(out, route.file), raw, { flag: 'wx' })
      written.add(route.file)
    }
    await writeFile(join(out, 'catalog.json'), manifest, { flag: 'wx' })
    await writeFile(join(out, 'routes.json'), table, { flag: 'wx' })
    return catalog
  } finally {
    release?.()
  }
}

export async function stageRelay(out: string, dist: string) {
  const catalog = await exportSite(out, dist)
  await bundleNode(out, { relay: 'relay/main.ts' })
  return catalog
}
