import { build } from 'esbuild'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { matchesGameBuild } from '../sdk/build.mjs'
import type { Game, GameDefinition, GuideSection } from '../sdk/catalog'
import { fileURL, groupFiles, playURL, type PackageGroups, type Resource } from '../shared/package'
import { ManifestError, validateGame } from './manifest'
import { digest, Site } from './site'

const text = new TextDecoder('utf-8', { fatal: true })
const marker = '<!--gamelobby-->'
const imageTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const

async function file(path: string, receiptLimit?: number): Promise<Buffer> {
  const stat = await lstat(path)
  if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('Expected a regular file: ' + path)
  if (receiptLimit !== undefined && stat.size > receiptLimit) throw new Error('Unexpected SDK receipt size at ' + path)
  const data = await readFile(path)
  if (data.length !== stat.size) throw new Error('File changed during packaging: ' + path)
  return data
}

// Check the actual bytes that will ship without running any game logic. Omitting
// resolveDir prevents an unbundled local dependency working only on the build PC.
async function validateAuthority(authority: Buffer, game: string) {
  const { metafile } = await build({
    stdin: { contents: authority, sourcefile: game + '/authority.mjs' },
    platform: 'node', target: 'node22', format: 'esm', bundle: true,
    logLevel: 'silent', write: false, metafile: true
  })
  if (!Object.values(metafile.outputs)[0].exports.includes('createAuthority')) {
    throw new Error(game + '/authority.mjs must export createAuthority')
  }
}

async function* paths(folder: string, prefix = ''): AsyncGenerator<string> {
  const directory = join(folder, prefix)
  const stat = await lstat(directory).catch(error => {
    if (!prefix && error.code === 'ENOENT') return null
    throw error
  })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error('Expected an asset directory: ' + directory)
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name < b.name ? -1 : 1)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry.name)) throw new Error('Invalid asset name: ' + entry.name)
    const path = prefix + entry.name
    if (entry.isDirectory()) yield* paths(folder, path + '/')
    else yield path
  }
}

function addBytes(total: number, size: number) {
  if (!Number.isSafeInteger(total + size)) throw new Error('Inexact package byte count')
  return total + size
}

/** Source sizes include every path. The catalog counts each distinct digest once. */
async function pack(site: Site, base: string, loadLast: Map<string, boolean>, bytes = 0) {
  const files: Resource[] = []
  function add(path: string, size: number, hash: string) {
    bytes = addBytes(bytes, size)
    const item: Resource = { path, bytes: size, digest: hash }
    const slash = path.indexOf('/')
    if (slash > 0) {
      const folder = path.slice(0, slash)
      if (loadLast.has(folder)) {
        loadLast.set(folder, true)
        item.later = true
      }
    }
    files.push(item)
  }
  const script = await file(base + '.js')
  const source = text.decode(script)
  if (!script.length || !Buffer.from(source).equals(script)) {
    throw new Error('Expected a non-empty UTF-8 entry point without a byte order mark: ' + base)
  }
  // The frame loads a classic script, not a module. Parse only, never run it here.
  try {
    new Script(source)
  } catch (error) {
    throw new Error('Expected a classic script in ' + base + '.js: ' + (error as Error).message)
  }
  const hash = digest(script)
  await site.write(fileURL(hash), 'application/octet-stream', script)
  add('', script.length, hash)
  for await (const path of paths(base)) {
    const resource = await site.asset(join(base, path))
    add(path, resource.bytes, resource.digest)
  }
  return { files, bytes }
}

// Verify what we staged, even if a game build was replaced partway through.
// An engine using its own protocol adapter can register without this SDK.
async function verifyReceipt(dir: string, source: GameDefinition, required: boolean, scripts: Record<string, string>) {
  const hint = 'Rebuild ' + source.id + ' with the current GameLobby SDK.'
  let stamp: Buffer
  try {
    stamp = await file(join(dir, 'gamelobby.json'), 128_000)
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(hint, { cause: error })
  }
  if (!await matchesGameBuild(stamp.toString('utf8'), scripts, source)) {
    throw new Error(hint + ' The SDK, game.json or the compiled game files differ from the build receipt.')
  }
}

export async function packageGame(site: Site, root: string, expectedId: string, sdk = false) {
  const source = validateGame(JSON.parse(text.decode(await file(join(root, 'game.json')))))
  if (source.id !== expectedId) throw new Error('Wrong game for ' + expectedId)
  const dir = join(root, 'dist')
  const template = await file(join(dir, 'index.html'))
  const markup = text.decode(template)
  if (markup.split(marker).length !== 2 || /<(script|iframe|base|object|embed)\b/i.test(markup)) {
    throw new Error('The game template needs one ' + marker + ' and no executable elements')
  }
  const bootstrap = (await readFile(new URL('bootstrap.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  const shell = markup.replace(marker, () => '<script>' + bootstrap + '</script>')
  async function artwork(name: string) {
    const format = name.split('.').at(-1) as keyof typeof imageTypes
    return (await site.asset(join(dir, 'art', name), imageTypes[format], format)).path
  }
  // One after the other, because the order of the files is part of the release ID.
  async function illustrated(guide: GuideSection[]) {
    const sections = structuredClone(guide)
    for (const entry of sections.flatMap(section => section.entries ?? [])) if (entry.image) entry.image = await artwork(entry.image)
    return sections
  }
  const loadLast = new Map(source.loadLast?.map(folder => [folder, false]))
  const core = await pack(site, join(dir, 'core'), loadLast, template.length)
  const files: PackageGroups = { '': groupFiles(core.files) }
  const scripts: Record<string, string> = { 'core.js': core.files[0].digest }
  const count = (files: PackageGroups[string]) => files.reduce((sum, [, bytes]) => addBytes(sum, bytes), 0)
  const inCore = new Set(files[''].map(([hash]) => hash)), added: PackageGroups[string] = []
  const game: Game = { ...source, image: await artwork(source.image), coreBytes: template.length + count(files['']), maps: [],
    ...(source.guide && { guide: await illustrated(source.guide) }) }
  const revision = [digest(template), digest(bootstrap), digest(JSON.stringify(core.files))]
  for (const map of source.maps) {
    const active = await pack(site, join(dir, 'maps', map.id), loadLast)
    files[map.id] = groupFiles(active.files)
    scripts['maps/' + map.id + '.js'] = active.files[0].digest
    const route = playURL(game.id, map.id)
    await site.write(route, 'text/html', shell, [digest(bootstrap), core.files[0].digest, active.files[0].digest])
    await site.write(route + 'package.json', 'application/json', JSON.stringify({ core: core.files, map: active.files }))
    const own = files[map.id].filter(([hash]) => !inCore.has(hash))
    for (const entry of own) added.push(entry)
    game.maps.push({ ...map, image: await artwork(map.image), bytes: count(own),
      ...(map.guide && { guide: await illustrated(map.guide) }) })
    revision.push(digest(JSON.stringify(active.files)))
  }
  const unique = count([...new Map(added)])
  addBytes(game.coreBytes, unique) // The whole install must have an exact size too.
  const sharedBytes = count(added) - unique
  if (sharedBytes) game.sharedBytes = sharedBytes
  for (const [i, folder] of (source.loadLast ?? []).entries()) {
    if (!loadLast.get(folder)) {
      throw new ManifestError('/loadLast/' + i, 'names a folder with no files in the core or maps: ' + folder)
    }
  }
  // The host imports only this explicitly registered module. No manifest field selects executable code.
  const authority = await file(join(dir, 'authority.mjs'))
  await validateAuthority(authority, game.id)
  scripts['authority.mjs'] = digest(authority)
  await verifyReceipt(dir, source, sdk || !!source.loadLast, scripts)
  revision.push(scripts['authority.mjs'])
  return { game, authority, packageBytes: core.bytes, core: core.files, files, revision: digest(JSON.stringify([game, revision])) }
}
