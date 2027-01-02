import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { protocolVersion, type Catalog, type Game } from '../sdk/catalog'
import type { PackageGroups, Resource } from '../shared/package'
import { derivedTypes, digest, Site } from './site'
import { packageGame } from './package'

const root = join(import.meta.dirname, '..')
const shared = { absWorkingDir: root, bundle: true, minify: true, legalComments: 'eof', format: 'esm' } as const
async function notices(dep: 'preact' | 'ws') {
  const sources = ['LICENSE', join('node_modules', dep, 'LICENSE')]
  const texts = await Promise.all(sources.map(file => readFile(join(root, file), 'utf8')))
  return '/*\n' + texts.join('\n') + '\n*/'
}

/** Compile all three from the same sources. Only the operator package needs relay.mjs. */
export async function bundleNode() {
  const { outputFiles } = await build({
    ...shared, platform: 'node', target: 'node22',
    entryPoints: { server: 'server/main.ts', worker: 'server/worker.ts', relay: 'relay/main.ts' },
    outdir: 'dist', outExtension: { '.js': '.mjs' }, write: false,
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    banner: { js: await notices('ws') +
      "\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
  })
  const file = (name: string) => {
    const output = outputFiles.find(f => basename(f.path) === name + '.mjs')
    if (!output) throw new Error('Missing build output for ' + name)
    return output.contents
  }
  return { server: file('server'), worker: file('worker'), relay: file('relay') }
}

export function processDigests({ server, worker, relay }: Awaited<ReturnType<typeof bundleNode>>) {
  return { server: digest(server), worker: digest(worker), relay: digest(relay) }
}

export const releaseId = (manifest: string | Buffer) => digest(manifest).replaceAll('+', '-').replaceAll('/', '_')

/** Inputs that can change the game package without changing any lobby executable.
 * Paths and line endings are the same in a Windows checkout and a Unix archive.
 */
export async function packagingDigest() {
  const inputs = [
    'scripts/bootstrap.js', 'scripts/build.mjs', 'scripts/manifest.ts', 'scripts/package.ts',
    'scripts/publish.ts', 'scripts/site.ts', 'scripts/stage.ts', 'shared/package.ts', 'sdk/authority.ts', 'sdk/build.mjs',
    'sdk/catalog.ts', 'sdk/connect.ts', 'sdk/game.schema.json', 'sdk/index.ts', 'sdk/package.json'
  ]
  const parts = await Promise.all(inputs.map(async path => {
    const text = await readFile(join(root, path), 'utf8')
    return [path, digest(text.replaceAll('\r\n', '\n'))]
  }))
  return digest(JSON.stringify(parts))
}

export async function bundleWeb() {
  const web = await build({ ...shared, entryPoints: ['web/main.ts'], outfile: 'dist/app.js', target: 'es2022',
    write: false, banner: { js: await notices('preact') } })
  const html = await readFile(join(root, 'web/index.html'))
  const script = web.outputFiles.find(file => file.path.endsWith('.js'))
  const styles = web.outputFiles.find(file => file.path.endsWith('.css'))
  if (!script || !styles || web.outputFiles.length !== 2) throw new Error('Expected one lobby script and stylesheet')
  // Hash a blank revision field, then fill it in the module itself. An old tab
  // must know its own build even after a new one starts serving the same URL.
  const application = (revision: string, files: string) =>
    'const __GAMELOBBY_REVISION__ = ' + JSON.stringify(revision) + ';\n' +
    'const __GAMELOBBY_FILES__ = ' + JSON.stringify(files) + ';\n' + script.text
  return { html, application, styles: styles.contents }
}

/** Each registration is local and reviewed. Nothing a client sends can install a game. */
export async function stage(out: string, registrations: { id: string; root: string; sdk?: boolean }[]) {
  const site = new Site(out)
  await mkdir(out, { recursive: true })
  const [{ html, application, styles }, processes, packaging] =
    await Promise.all([bundleWeb(), bundleNode(), packagingDigest()])
  await writeFile(join(out, 'server.mjs'), processes.server)
  await writeFile(join(out, 'worker.mjs'), processes.worker)
  await site.write('/', 'text/html', html)
  await site.write('/app.css', 'text/css', styles)

  const games: Game[] = []
  const cores: Record<string, Resource[]> = Object.create(null)
  const inventory: Record<string, PackageGroups> = Object.create(null)
  const packages: { revision: string; authority: string }[] = []
  if (!registrations.length) throw new Error('Register at least one game')
  for (const { id, root, sdk } of registrations) {
    if (games.some(game => game.id === id)) throw new Error('Duplicate game ID: ' + id)
    const { game, authority, core, files, revision } = await packageGame(site, root, id, sdk)
    cores[id] = core
    inventory[id] = files
    await writeFile(join(out, 'game-' + games.length + '.mjs'), authority)
    games.push(game)
    packages.push({ revision, authority: digest(authority) })
  }
  await site.write('/cores.json', 'application/json', JSON.stringify(cores))
  // Keep the game IDs even for identical files shared by two games.
  const index = JSON.stringify(inventory)
  const files = digest(index)
  await site.write('/files.json', 'application/json', index)
  if (packaging !== await packagingDigest()) throw new Error('Packaging sources changed. Run the build again.')
  // Both desktop and operator exports must come from the same complete release.
  const release = JSON.stringify({
    protocolVersion, packaging, application: digest(application('', files)), processes: processDigests(processes), files,
    games: digest(JSON.stringify(games)), routes: site.revision(), packages
  })
  const revision = releaseId(release)
  await writeFile(join(out, 'release.json'), release)
  await site.write('/app.js', derivedTypes['/app.js'], application(revision, files))
  const catalog: Catalog = { protocolVersion, revision, games }
  const bytes = JSON.stringify(catalog)
  await writeFile(join(out, 'catalog.json'), bytes)
  await site.write('/catalog.json', derivedTypes['/catalog.json'], bytes)
  // Another desktop compares this before it joins. It stays small however much the games say about themselves.
  await site.write('/revision.json', derivedTypes['/revision.json'], JSON.stringify({ revision }))
  await site.finish()
  return catalog
}
