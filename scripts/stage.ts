import { build, type BuildOptions } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { protocolVersion, type Catalog, type Game } from '../sdk/catalog'
import type { Resource } from '../shared/package'
import { digest, Site } from './site'
import { packageGame } from './package'

const shared = { bundle: true, minify: true, legalComments: 'eof', format: 'esm' } as const
const license = async (dep: string) => '/*\n' + (await readFile(dep + '/LICENSE', 'utf8')) + '\n*/'

/** Standalone Node processes use the same runtime and WebSocket library. */
export async function bundleNode(out: string, entryPoints: Record<string, string>) {
  const server: BuildOptions = {
    ...shared, platform: 'node', target: 'node22',
    entryPoints,
    outdir: out, outExtension: { '.js': '.mjs' },
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    banner: { js: await license('node_modules/ws') +
      "\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
  }
  await build(server)
}

/** Each registration is local and reviewed. Nothing a client sends can install a game. */
export async function stage(out: string, registrations: { id: string; root: string }[]) {
  const site = new Site(out)
  await mkdir(out, { recursive: true })
  const [web] = await Promise.all([
    build({ ...shared, entryPoints: ['web/main.ts'], outfile: join(out, 'app.js'), target: 'es2022',
      write: false, banner: { js: await license('node_modules/preact') } }),
    bundleNode(out, { server: 'server/main.ts', worker: 'server/worker.ts' })
  ])
  const html = await readFile('web/index.html')
  await site.write('/', 'text/html', html)
  for (const asset of web.outputFiles) {
    if (asset.path.endsWith('.js')) await site.write('/app.js', 'text/javascript', asset.contents)
    else if (asset.path.endsWith('.css')) await site.write('/app.css', 'text/css', asset.contents)
    else throw new Error('Unregistered application asset ' + asset.path)
  }

  const games: Game[] = []
  const cores: Record<string, Resource[]> = Object.create(null)
  const revisions = [
    digest(html), ...web.outputFiles.map(asset => digest(asset.contents)),
    digest(await readFile(join(out, 'server.mjs'))),
    digest(await readFile(join(out, 'worker.mjs')))
  ]
  if (!registrations.length) throw new Error('Register at least one game')
  for (const { id, root } of registrations) {
    if (games.some(game => game.id === id)) throw new Error('Duplicate game ID: ' + id)
    const { game, authority, core, revision } = await packageGame(site, root, id)
    cores[id] = core
    await writeFile(join(out, 'game-' + games.length + '.mjs'), authority)
    games.push(game)
    revisions.push(revision)
  }
  const revision = digest(JSON.stringify([protocolVersion, revisions])).replaceAll('+', '-').replaceAll('/', '_')
  const catalog: Catalog = { protocolVersion, revision, games }
  const bytes = JSON.stringify(catalog)
  await writeFile(join(out, 'catalog.json'), bytes)
  await site.write('/catalog.json', 'application/json', bytes)
  await site.write('/cores.json', 'application/json', JSON.stringify(cores))
  await site.finish()
  return catalog
}
