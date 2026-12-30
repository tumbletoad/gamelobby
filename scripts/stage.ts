import { build, type BuildOptions } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { protocolVersion, type Catalog, type Game } from '../sdk/catalog'
import { digest, Site } from './site'
import { packageGame } from './package'

const shared = { bundle: true, minify: true, legalComments: 'eof', format: 'esm' } as const
const license = async (dep: string) => '/*\n' + (await readFile(dep + '/LICENSE', 'utf8')) + '\n*/'

/** Each registration is local and reviewed. Nothing a client sends can install a game. */
export async function stage(out: string, registrations: { id: string; root: string }[]) {
  const site = new Site(out)
  await mkdir(out, { recursive: true })
  const server: BuildOptions = {
    ...shared, platform: 'node', target: 'node22',
    entryPoints: { server: 'server/main.ts', worker: 'server/worker.ts' },
    outdir: out, outExtension: { '.js': '.mjs' },
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    banner: { js: await license('node_modules/ws') +
      "\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
  }
  const [web] = await Promise.all([
    build({ ...shared, entryPoints: ['web/main.ts'], outfile: join(out, 'app.js'), target: 'es2022',
      write: false, banner: { js: await license('node_modules/preact') } }),
    build(server)
  ])
  await site.write('/', 'text/html', await readFile('web/index.html'))
  for (const asset of web.outputFiles) {
    if (asset.path.endsWith('.js')) await site.write('/app.js', 'text/javascript', asset.contents)
    else if (asset.path.endsWith('.css')) await site.write('/app.css', 'text/css', asset.contents)
    else throw new Error('Unregistered application asset ' + asset.path)
  }

  const games: Game[] = []
  const revisions: string[] = []
  const imports: string[] = []
  const factories: string[] = []
  for (const { id, root } of registrations) {
    const { game, authority, revision } = await packageGame(site, root, id)
    const index = games.length
    const file = 'game-' + index + '.mjs'
    await writeFile(join(out, file), authority)
    imports.push(`import {createAuthority as game${index}} from './${file}'`)
    factories.push(`[${JSON.stringify(id)},game${index}]`)
    games.push(game)
    revisions.push(revision)
  }
  const registry = [
    ...imports,
    `const games = new Map([${factories.join(',')}])`,
    'export function createAuthority(match, output) { return games.get(match.gameId)(match, output) }'
  ]
  await writeFile(join(out, 'authority.mjs'), registry.join('\n') + '\n')
  const revision = digest(JSON.stringify([protocolVersion, revisions])).replaceAll('+', '-').replaceAll('/', '_')
  const catalog: Catalog = { protocolVersion, revision, games }
  const bytes = JSON.stringify(catalog)
  await writeFile(join(out, 'catalog.json'), bytes)
  await site.write('/catalog.json', 'application/json', bytes)
  await site.finish()
  return catalog
}
