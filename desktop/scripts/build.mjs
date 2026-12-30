import { build } from 'esbuild'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')

/** Stage the app and one built lobby. Development and packages run the same files. */
export async function stage(lobby, out) {
  await rm(out, { recursive: true, force: true })
  const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], legalComments: 'none' }
  await build({ ...shared, entryPoints: [join(root, 'src/main.ts')], outfile: join(out, 'main.mjs'), format: 'esm' })
  await build({ ...shared, entryPoints: [join(root, 'src/preload.ts')], outfile: join(out, 'preload.cjs'), format: 'cjs' })
  await cp(lobby, join(out, 'lobby'), { recursive: true })
  await cp(join(root, 'icon/icon.png'), join(out, 'icon.png'))
  const { name, productName, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await writeFile(join(out, 'package.json'), JSON.stringify({ name, productName, version, type: 'module', main: 'main.mjs' }))
}

if (process.argv[1] === import.meta.filename) {
  await stage(join(root, '../dist'), join(root, 'build/app'))
}
