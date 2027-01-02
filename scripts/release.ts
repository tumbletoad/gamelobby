import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { protocolVersion, packageLimit, type Catalog } from '../sdk/catalog'
import type { Route } from '../server/assets'
import { claimBuild } from '../shared/build'
import { derivedTypes, digest, routeDigest } from './site'
import { bundleNode, bundleWeb, packagingDigest, processDigests, releaseId } from './stage'

type Target = { type: 'desktop' | 'relay'; out: string } | { type: 'verify' }
type Report = (line: string) => void

function rebuild(detail = '', cause?: unknown) {
  const action = 'Rebuild GameLobby with npm run build in the repository root before packaging.'
  return new Error(detail ? detail + '. ' + action : action, { cause })
}

async function read(path: string, limit = packageLimit) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid release file')
    return await readFile(path)
  } catch (error) {
    throw rebuild('Could not read ' + path, error)
  }
}

function metadata(bytes: Buffer) {
  try {
    const value = JSON.parse(bytes.toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch (error) {
    throw rebuild('Incomplete release metadata', error)
  }
  throw rebuild('Invalid release metadata')
}

async function put(target: Target, file: string, bytes: Uint8Array) {
  if (target.type === 'verify') return
  const path = join(target.out, file)
  await writeFile(path, bytes, { flag: 'wx' })
  if (!(await readFile(path)).equals(bytes)) throw new Error('Incomplete release copy: ' + file)
}

/** Recompile from this checkout so a new host, preload or operator cannot ship with an old lobby. */
async function checkModules(target: Target, dist: string, catalog: Catalog) {
  const manifest = await read(join(dist, 'release.json'))
  if (releaseId(manifest) !== catalog.revision) throw rebuild()
  const release = metadata(manifest)
  if (release.protocolVersion !== protocolVersion || !release.routes || !release.games ||
      !release.processes || !Array.isArray(release.packages) || release.packages.length !== catalog.games.length) throw rebuild()
  if (release.games !== digest(JSON.stringify(catalog.games))) throw new Error('Different catalogs in release')
  const [compiled, web, packaging] = await Promise.all([bundleNode(), bundleWeb(), packagingDigest()])
  if (release.packaging !== packaging) {
    throw new Error('The game packager, loader or SDK changed. Rebuild GameLobby and its games with npm run setup in the repository root.')
  }
  if (!release.files || release.application !== digest(web.application('', release.files))) throw rebuild()
  const current = processDigests(compiled)
  for (const name of ['server', 'worker', 'relay'] as const) {
    if (release.processes[name] !== current[name]) throw rebuild()
    if (name !== 'relay' && digest(await read(join(dist, name + '.mjs'))) !== current[name]) throw rebuild()
  }
  const authorities: string[] = []
  for (const [i, game] of release.packages.entries()) {
    const file = 'game-' + i + '.mjs'
    const content = await read(join(dist, file), Infinity)
    if (digest(content) !== game?.authority) throw rebuild()
    authorities.push(game.authority)
    if (target.type === 'desktop') await put(target, file, content)
  }
  if (target.type === 'desktop') {
    await put(target, 'server.mjs', compiled.server)
    await put(target, 'worker.mjs', compiled.worker)
    await put(target, 'release.json', manifest)
  } else if (target.type === 'relay') {
    await put(target, 'relay.mjs', compiled.relay)
  }
  return { web, routes: release.routes, files: release.files, authorities }
}

async function checkRelease(target: Target, dist: string, log?: Report) {
  const unlock = claimBuild(dist, 'host')
  try {
    if (target.type !== 'verify') {
      await mkdir(target.out, { recursive: true })
      if (!(await lstat(target.out)).isDirectory() || (await readdir(target.out)).length) {
        throw new Error('A release needs a new, empty directory')
      }
    }
    const manifest = await read(join(dist, 'catalog.json'))
    const catalog: Catalog = metadata(manifest)
    if (catalog.protocolVersion !== protocolVersion || !/^[\w-]{64}$/.test(catalog.revision) ||
        !Array.isArray(catalog.games) || !catalog.games.length) throw rebuild()
    const { web, routes: expected, files, authorities } = await checkModules(target, dist, catalog)
    const table = await read(join(dist, 'routes.json'))
    const routes: Record<string, Route> = metadata(table)
    const site = await lstat(join(dist, 'site')).catch(() => null)
    if (!site?.isDirectory()) throw rebuild('Expected a local site directory')
    for (const path of ['/', '/app.js', '/app.css', '/catalog.json', '/revision.json', '/cores.json', '/files.json']) {
      if (!Object.hasOwn(routes, path)) throw rebuild('Incomplete release: ' + path)
    }
    if (target.type !== 'verify') await mkdir(join(target.out, 'site'))
    const written = new Set<string>()
    for (const [path, route] of Object.entries(routes)) {
      if (!route || typeof route.gzip !== 'boolean' || !/^site\/[\w-]{64}(?:\.gz)?$/.test(route.file) ||
          !Number.isSafeInteger(route.bytes) || route.bytes < 0 || route.bytes > packageLimit) {
        throw rebuild('Invalid release route: ' + path)
      }
      if ((path === '/app.js' || path === '/catalog.json' || path === '/revision.json') &&
          (route.type !== derivedTypes[path] || route.immutable !== false || route.hashes !== undefined)) {
        throw rebuild('Invalid release route: ' + path)
      }
      const raw = await read(join(dist, route.file))
      let bytes: Buffer
      try {
        bytes = route.gzip ? gunzipSync(raw, { maxOutputLength: Math.max(1, route.bytes) }) : raw
      } catch (error) {
        throw rebuild('Damaged release file: ' + path, error)
      }
      if (raw.length !== route.stored || bytes.length !== route.bytes ||
          route.file !== 'site/' + releaseId(bytes) + (route.gzip ? '.gz' : '')) throw rebuild('Damaged release file: ' + path)
      if (path === '/' && !bytes.equals(web.html)) throw rebuild()
      if (path === '/app.css' && !bytes.equals(web.styles)) throw rebuild()
      if (path === '/files.json' && digest(bytes) !== files) throw rebuild('Wrong game file list')
      if (path === '/app.js' && !bytes.equals(Buffer.from(web.application(catalog.revision, files)))) {
        throw new Error('Different lobby script in release')
      }
      if (path === '/catalog.json' && !bytes.equals(manifest)) throw new Error('Different catalogs in release')
      if (path === '/revision.json' && bytes.toString() !== JSON.stringify({ revision: catalog.revision })) throw new Error('Different revision in release')
      if (written.has(route.file)) continue
      await put(target, route.file, raw)
      written.add(route.file)
    }
    if (routeDigest(Object.entries(routes)) !== expected) throw rebuild()
    await put(target, 'catalog.json', manifest)
    await put(target, 'routes.json', table)
    log?.('Catalog revision: ' + catalog.revision)
    for (const [i, game] of catalog.games.entries()) {
      log?.(`${game.id} ${game.version}   authority SHA-384 ${authorities[i]}`)
    }
    return catalog
  } finally {
    unlock?.()
  }
}

/** Validate the staged host and every served file before replacing a playable build. */
export function verifyRelease(dist: string) {
  return checkRelease({ type: 'verify' }, dist)
}

/** A desktop runs the host, worker and reviewed simulations locally. */
export function stageDesktop(out: string, dist: string, log?: Report) {
  return checkRelease({ type: 'desktop', out }, dist, log)
}

/** An operator gets the public routes and its own process only. */
export function stageRelay(out: string, dist: string, log?: Report) {
  return checkRelease({ type: 'relay', out }, dist, log)
}
