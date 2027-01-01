// Build-time only. Browsers and game workers do not import this module.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const sdk = ['authority.ts', 'catalog.ts', 'connect.ts', 'index.ts']

async function signature() {
  const sources = await Promise.all(sdk.map(async path => {
    const body = await readFile(new URL(path, import.meta.url), 'utf8')
    return [path, body.replaceAll('\r\n', '\n')]
  }))
  const { imports, exports } = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'))
  return createHash('sha384').update(JSON.stringify([imports, exports, sources])).digest('base64')
}

/** The build already checks asset files independently of the bundled SDK. */
async function scriptHash(file) {
  const hash = createHash('sha384')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('base64')
}

// Ignore whitespace and line endings just as the launcher does.
const gameHash = source => createHash('sha384').update(JSON.stringify(source)).digest('base64')

async function declaration(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))
  return gameHash(JSON.parse(text))
}

/** Same format in clean copies on Windows, macOS and Linux, regardless of map order. */
function receipt(version, game, scripts) {
  const names = Object.keys(scripts).sort()
  return JSON.stringify({ sdk: version, game, scripts: names.map(name => [name, scripts[name]]) }) + '\n'
}

/** Call after writing game.json and before bundling. Pass the finished output directory to the returned function. */
export async function beginGameBuild(root = '.') {
  const path = resolve(root, 'game.json')
  const [version, game] = await Promise.all([signature(), declaration(path)])
  return async function finish(dist) {
    const scripts = {}
    const maps = await readdir(join(dist, 'maps'), { withFileTypes: true })
    const entries = maps.filter(item => item.isFile() && item.name.endsWith('.js')).map(item => 'maps/' + item.name)
    if (!entries.length) throw new Error('Expected at least one map script')
    for (const name of ['core.js', 'authority.mjs', ...entries]) scripts[name] = await scriptHash(join(dist, name))
    if (await signature() !== version) throw new Error('GameLobby SDK changed during the build. Build this game again.')
    if (await declaration(path) !== game) throw new Error('game.json changed during the build. Build this game again.')
    await writeFile(join(dist, 'gamelobby.json'), receipt(version, game, scripts))
  }
}

/** The lobby passes the digests of the bytes it actually staged. */
export async function matchesGameBuild(stamp, scripts, source) {
  return stamp === receipt(await signature(), gameHash(source), scripts)
}
