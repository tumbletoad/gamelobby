import { build } from 'esbuild'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')

const copy = (from, to) => cp(from, to, { recursive: true })

/** Stage the app and one built lobby. Development and packages run the same files. */
export async function stage(lobby, out, add = copy) {
  await rm(out, { recursive: true, force: true })
  const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], legalComments: 'none' }
  await build({ ...shared, entryPoints: [join(root, 'src/main.ts')], outfile: join(out, 'main.mjs'), format: 'esm' })
  await build({ ...shared, entryPoints: [join(root, 'src/preload.ts')], outfile: join(out, 'preload.cjs'), format: 'cjs' })
  await add(lobby, join(out, 'lobby'))
  await cp(join(root, 'icon/icon.png'), join(out, 'icon.png'))
  const { name, productName, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await writeFile(join(out, 'package.json'), JSON.stringify({ name, productName, version, type: 'module', main: 'main.mjs' }))
}

if (process.argv[1] === import.meta.filename) {
  // The root build decides which files belong to a release and refuses any that differ from the sources.
  const { tsImport } = await import('tsx/esm/api')
  const { stageDesktop } = await tsImport('../../scripts/release.ts', import.meta.url)
  await stage(join(root, '../dist'), join(root, 'build/app'), (dist, lobby) => stageDesktop(lobby, dist))
}
