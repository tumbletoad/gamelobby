import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { packageLimit, type Game } from '../sdk/catalog'
import { fileURL, playURL, type Resource } from '../shared/package'
import { validateGame } from './manifest'
import { digest, Site } from './site'

const text = new TextDecoder('utf-8', { fatal: true })
const marker = '<!--gamelobby-->'
const imageTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const

async function file(path: string, available = packageLimit): Promise<Buffer> {
  const stat = await lstat(path)
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + path)
  if (stat.size > available) throw new Error('Package exceeds 100 MB at ' + path)
  const data = await readFile(path)
  if (data.length !== stat.size) throw new Error('File changed during packaging: ' + path)
  return data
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

/** A package contains one entry point and any binary sidecars. Count decoded bytes once. */
async function pack(site: Site, base: string, bytes = 0) {
  const files: Resource[] = []
  async function add(path: string, data: Buffer) {
    bytes += data.length
    const hash = digest(data)
    await site.write(fileURL(hash), 'application/octet-stream', data)
    files.push({ path, bytes: data.length, digest: hash })
  }
  const script = await file(base + '.js', packageLimit - bytes)
  if (!script.length || !Buffer.from(text.decode(script)).equals(script)) {
    throw new Error('Expected a non-empty UTF-8 entry point without a byte order mark: ' + base)
  }
  await add('', script)
  for await (const path of paths(base)) {
    await add(path, await file(join(base, path), packageLimit - bytes))
  }
  return { files, bytes }
}

export async function packageGame(site: Site, root: string, expectedId: string) {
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
    const image = await file(join(dir, 'art', name))
    const format = name.split('.').at(-1) as keyof typeof imageTypes
    const url = '/art/' + fileURL(digest(image)).slice('/files/'.length) + '.' + format
    await site.write(url, imageTypes[format], image)
    return url
  }
  const core = await pack(site, join(dir, 'core'), template.length)
  const game: Game = { ...source, image: await artwork(source.image), coreBytes: core.bytes, maps: [] }
  const revision = [digest(template), digest(bootstrap), digest(JSON.stringify(core.files))]
  for (const map of source.maps) {
    const active = await pack(site, join(dir, 'maps', map.id))
    const route = playURL(game.id, map.id)
    await site.write(route, 'text/html', shell, [digest(bootstrap), core.files[0].digest, active.files[0].digest])
    await site.write(route + 'package.json', 'application/json', JSON.stringify({ core: core.files, map: active.files }))
    game.maps.push({ ...map, image: await artwork(map.image), bytes: active.bytes })
    revision.push(digest(JSON.stringify(active.files)))
  }
  // The host imports only this explicitly registered module. No manifest field selects executable code.
  const authority = await file(join(dir, 'authority.mjs'), Infinity)
  revision.push(digest(authority))
  return { game, authority, revision: digest(JSON.stringify([game, revision])) }
}
