import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { protocolVersion, type Catalog } from '../sdk/catalog'
import type { Route } from '../server/assets'
import { claimBuild } from '../shared/build'
import { fileKey } from '../shared/package'
import { derivedTypes, digest, routeDigest } from './site'
import { bundleNode, bundleWeb, packagingDigest, processDigests, releaseId } from './stage'

type Target = { type: 'desktop' | 'relay'; out: string } | { type: 'verify' }
type Report = (line: string) => void

function rebuild(detail = '', cause?: unknown) {
  const action = 'Rebuild GameLobby with npm run build in the repository root before packaging.'
  return new Error(detail ? detail + '. ' + action : action, { cause })
}

async function read(path: string) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('Invalid release file')
    const data = await readFile(path)
    if (data.length !== stat.size) throw new Error('Incomplete release file')
    return data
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
    const content = await read(join(dist, file))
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

// A compressed route can be much larger than its on-disk representation. Stop at
// the declared length and verify both representations without buffering a whole asset.
async function checkRoute(source: string, route: Route) {
  const stat = await lstat(source)
  if (!stat.isFile() || stat.size !== route.stored) throw new Error('Invalid stored size')
  const raw = createHash('sha384'), decoded = createHash('sha384')
  let bytes = 0
  const input = createReadStream(source)
  input.on('data', chunk => { raw.update(chunk) })
  async function measure(stream: AsyncIterable<Buffer>) {
    for await (const chunk of stream) {
      bytes += chunk.length
      if (bytes > route.bytes) throw new Error('Decoded length exceeds declared size')
      decoded.update(chunk)
    }
  }
  if (route.gzip) await pipeline(input, createGunzip(), measure)
  else await measure(input)
  const hash = decoded.digest('base64')
  const file = 'site/' + fileKey(hash) + (route.gzip ? '.gz' : '')
  if (input.bytesRead !== route.stored || bytes !== route.bytes || file !== route.file) throw new Error('Wrong file or size')
  return { hash, storedHash: raw.digest('base64') }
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
          !Number.isSafeInteger(route.bytes) || route.bytes < 0 ||
          !Number.isSafeInteger(route.stored) || route.stored < 0) {
        throw rebuild('Invalid release route: ' + path)
      }
      if ((path === '/app.js' || path === '/catalog.json' || path === '/revision.json') &&
          (route.type !== derivedTypes[path] || route.immutable !== false || route.hashes !== undefined)) {
        throw rebuild('Invalid release route: ' + path)
      }
      const source = join(dist, route.file)
      const { hash, storedHash } = await checkRoute(source, route).catch(error => {
        throw rebuild('Damaged release file: ' + path, error)
      })
      if (path === '/' && hash !== digest(web.html)) throw rebuild()
      if (path === '/app.css' && hash !== digest(web.styles)) throw rebuild()
      if (path === '/files.json' && hash !== files) throw rebuild('Wrong game file list')
      if (path === '/app.js' && hash !== digest(web.application(catalog.revision, files))) {
        throw new Error('Different lobby script in release')
      }
      if (path === '/catalog.json' && hash !== digest(manifest)) throw new Error('Different catalogs in release')
      if (path === '/revision.json' && hash !== digest(JSON.stringify({ revision: catalog.revision }))) throw new Error('Different revision in release')
      if (target.type === 'verify' || written.has(route.file)) continue
      const destination = join(target.out, route.file)
      await copyFile(source, destination, constants.COPYFILE_EXCL)
      const copy = createHash('sha384')
      for await (const chunk of createReadStream(destination)) copy.update(chunk)
      if (copy.digest('base64') !== storedHash) throw new Error('Incomplete release copy: ' + route.file)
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
