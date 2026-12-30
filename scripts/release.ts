import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { protocolVersion, packageLimit, type Catalog } from '../sdk/catalog'
import type { Route } from '../server/assets'
import { claimBuild } from '../shared/build'
import { digest, fileIndex, routeDigest } from './site'
import { bundleNode, bundleWeb, processDigests, releaseId } from './stage'

type Target = 'desktop' | 'relay'

function rebuild() {
  return new Error('Rebuild GameLobby with npm run build in the repository root before packaging.')
}

async function read(path: string, limit = packageLimit) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid release file: ' + path)
  return readFile(path)
}

async function put(out: string, file: string, bytes: Uint8Array) {
  const path = join(out, file)
  await writeFile(path, bytes, { flag: 'wx' })
  if (!(await readFile(path)).equals(bytes)) throw new Error('Incomplete release copy: ' + file)
}

/** Recompile from this checkout so a new host, preload or operator cannot ship with an old lobby. */
async function checkModules(target: Target, out: string, dist: string, catalog: Catalog) {
  const manifest = await read(join(dist, 'release.json')).catch(() => { throw rebuild() })
  if (releaseId(manifest) !== catalog.revision) throw rebuild()
  const release = JSON.parse(manifest.toString('utf8'))
  if (release.protocolVersion !== protocolVersion || !release.routes || !release.games ||
      !release.processes || !Array.isArray(release.packages) || release.packages.length !== catalog.games.length) throw rebuild()
  if (release.games !== digest(JSON.stringify(catalog.games))) throw new Error('Different catalogs in release')
  const [compiled, web] = await Promise.all([bundleNode(), bundleWeb()])
  if (release.application !== digest(web.application(''))) throw rebuild()
  const current = processDigests(compiled)
  for (const name of ['server', 'worker', 'relay'] as const) {
    if (release.processes[name] !== current[name]) throw rebuild()
    if (name !== 'relay' && digest(await read(join(dist, name + '.mjs'))) !== current[name]) throw rebuild()
  }
  for (const [i, game] of release.packages.entries()) {
    const file = 'game-' + i + '.mjs'
    const content = await read(join(dist, file), Infinity)
    if (digest(content) !== game.authority) throw rebuild()
    if (target === 'desktop') await put(out, file, content)
  }
  if (target === 'desktop') {
    await put(out, 'server.mjs', compiled.server)
    await put(out, 'worker.mjs', compiled.worker)
    await put(out, 'release.json', manifest)
  } else {
    await put(out, 'relay.mjs', compiled.relay)
  }
  return { web, routes: release.routes }
}

async function copyRelease(target: Target, out: string, dist: string) {
  const unlock = claimBuild(dist, 'host')
  try {
    await mkdir(out, { recursive: true })
    if (!(await lstat(out)).isDirectory() || (await readdir(out)).length) {
      throw new Error('A release needs a new, empty directory')
    }
    const manifest = await read(join(dist, 'catalog.json')).catch(() => { throw rebuild() })
    const catalog: Catalog = JSON.parse(manifest.toString('utf8'))
    if (catalog.protocolVersion !== protocolVersion || !/^[\w-]{64}$/.test(catalog.revision)) throw rebuild()
    const { web, routes: expected } = await checkModules(target, out, dist, catalog)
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
      if (raw.length !== route.stored || bytes.length !== route.bytes ||
          route.file !== 'site/' + releaseId(bytes) + (route.gzip ? '.gz' : '')) throw new Error('Damaged release file: ' + path)
      if (path === '/' && !bytes.equals(web.html)) throw rebuild()
      if (path === '/app.css' && !bytes.equals(web.styles)) throw rebuild()
      if (path === '/app.js' && !bytes.equals(Buffer.from(web.application(catalog.revision)))) {
        throw new Error('Different lobby script in release')
      }
      if (path === '/catalog.json' && !bytes.equals(manifest)) throw new Error('Different catalogs in release')
      if (path === '/files.json' && !bytes.equals(Buffer.from(fileIndex(Object.keys(routes))))) throw rebuild()
      if (written.has(route.file)) continue
      await put(out, route.file, raw)
      written.add(route.file)
    }
    if (routeDigest(Object.entries(routes)) !== expected) throw rebuild()
    await put(out, 'catalog.json', manifest)
    await put(out, 'routes.json', table)
    return catalog
  } finally {
    unlock?.()
  }
}

/** A desktop runs the host, worker and reviewed simulations locally. */
export function stageDesktop(out: string, dist: string) {
  return copyRelease('desktop', out, dist)
}

/** An operator gets the public routes and its own process only. */
export function stageRelay(out: string, dist: string) {
  return copyRelease('relay', out, dist)
}
