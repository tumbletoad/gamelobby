import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { packageLimit } from '../sdk/catalog.ts'
import { fileURL, playURL } from '../shared/package.ts'
import { ManifestError, validateGame } from './manifest.ts'
import { packageGame } from './package.ts'
import { Site } from './site.ts'

const usage = 'npm run check:game -- <game folder> [--manifest | [--sdk] [--from <map ID>]] [--json]'

// Measure the representations the browser asks for. Art, lobby pages and match
// traffic are separate. A match always needs a fresh game document and index.
async function measure(out, game, from) {
  const routes = JSON.parse(await readFile(join(out, 'routes.json'), 'utf8'))
  const files = new Map()
  for (const map of game.maps) {
    const url = playURL(game.id, map.id)
    const index = routes[url + 'package.json']
    const bytes = await readFile(join(out, index.file))
    const entry = JSON.parse(index.gzip ? gunzipSync(bytes) : bytes)
    const keys = group => group.map(f => fileURL(f.digest))
    files.set(map.id, {
      core: keys(entry.core), map: keys(entry.map),
      // The whole package, because that is what the limit is about.
      mapBytes: entry.map.reduce((sum, { bytes }) => sum + bytes, 0),
      documentBytes: index.stored + routes[url].stored
    })
  }
  const cached = new Set(files.get(game.maps[0].id).core)
  if (from) for (const path of files.get(from).map) cached.add(path)
  return game.maps.map(({ id }) => {
    const entry = files.get(id)
    let firstBytes = 0, additionalBytes = 0
    for (const path of new Set([...entry.core, ...entry.map])) {
      const transfer = routes[path].stored
      firstBytes += transfer
      if (!cached.has(path)) additionalBytes += transfer
    }
    return { id, mapBytes: entry.mapBytes, firstBytes, additionalBytes, documentBytes: entry.documentBytes }
  })
}

// Optional asset folders may be absent. Flag likely spelling and layout
// mistakes while leaving unrelated build output out of the game.
async function skippedFolders(root, maps) {
  const dist = join(root, 'dist')
  const warnings = []
  const names = new Set(maps.map(m => m.id))
  for (const entry of await readdir(dist, { withFileTypes: true })) {
    if (entry.isDirectory() && !['art', 'core', 'maps'].includes(entry.name)) {
      warnings.push('Unused folder ' + JSON.stringify('dist/' + entry.name + '/') + '. Shared assets belong in dist/core/.')
    }
  }
  for (const entry of await readdir(join(dist, 'maps'), { withFileTypes: true })) {
    if (entry.isDirectory() && !names.has(entry.name)) {
      warnings.push('No map in game.json uses ' + JSON.stringify('dist/maps/' + entry.name + '/'))
    } else if (entry.isFile() && entry.name.endsWith('.js') && !names.has(entry.name.slice(0, -3))) {
      warnings.push('Unlisted map script ' + JSON.stringify('dist/maps/' + entry.name) + '. Check game.json or clean your build.')
    }
  }
  return warnings.sort()
}

async function check() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    manifest: { type: 'boolean' }, sdk: { type: 'boolean' }, from: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean' }
  } })
  if (values.help) return console.log(usage)
  if (positionals.length !== 1 || (values.manifest && (values.sdk || values.from !== undefined))) {
    throw new Error(usage)
  }
  const root = resolve(positionals[0])
  const path = join(root, 'game.json')
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > packageLimit) throw new Error('Expected game.json to be a regular file of at most 100 MB')
  const manifest = validateGame(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))))
  const { protocolVersion, id } = manifest
  const title = game => id + ' ' + game.version + ' · GameLobby protocol ' + protocolVersion
  if (values.manifest) {
    const maps = manifest.maps.map(m => m.id)
    return console.log(values.json ? JSON.stringify({ protocolVersion, id, version: manifest.version, maps }) :
      [title(manifest), 'Manifest passed', ...maps].join('\n'))
  }

  // Never run the game, change the registration list or replace a working build.
  const warnings = await skippedFolders(root, manifest.maps)
  for (const warning of warnings) console.warn('Warning:', warning)
  const out = await mkdtemp(join(await realpath(tmpdir()), 'gamelobby-check-game-'))
  try {
    const site = new Site(out)
    const { game, packageBytes } = await packageGame(site, root, id, values.sdk)
    await site.finish()
    const { from } = values
    if (from !== undefined && !game.maps.some(m => m.id === from)) {
      throw new Error('Unknown starting map. Choose ' + game.maps.map(m => m.id).join(', '))
    }
    const maps = await measure(out, game, from)
    if (values.json) return console.log(JSON.stringify({
      protocolVersion, id, version: game.version, coreBytes: packageBytes, packageLimit, from: from ?? null, maps, warnings
    }))
    const bytes = n => n.toLocaleString('en-US') + ' B'
    console.log(title(game))
    console.log('Core', bytes(packageBytes), '· limit per package', bytes(packageLimit), 'before compression')
    console.log('First and additional downloads count unique game files with gzip where available.')
    console.log('Additional assumes a cached core' + (from ? ' and ' + from : '') + '. Document and index are separate.')
    for (const map of maps) {
      console.log(map.id, '· map', bytes(map.mapBytes), '· first', bytes(map.firstBytes),
        '· additional', bytes(map.additionalBytes), '· document and index', bytes(map.documentBytes))
    }
  } finally {
    if (await realpath(out) === out) await rm(out, { recursive: true, force: true })
  }
}

check().catch(error => {
  const args = process.argv.slice(2)
  const flag = args.indexOf('--json')
  if (flag >= 0 && !args.slice(0, flag).includes('--')) console.log(JSON.stringify({
    error: error.message, pointer: error instanceof ManifestError ? error.pointer : undefined
  }))
  console.error(error.message)
  process.exitCode = 1
})
