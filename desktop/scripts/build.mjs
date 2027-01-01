import { build } from 'esbuild'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { claim } from './claim.mjs'
export { claim }

const root = join(import.meta.dirname, '..')

const copy = (from, to) => cp(from, to, { recursive: true })

/** Stage the app and one built lobby. Development and packages run the same files. */
export async function stage(lobby, out, { add = copy, timer = null } = {}) {
  await rm(out, { recursive: true, force: true })
  const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], legalComments: 'none' }
  await build({ ...shared, entryPoints: [join(root, 'src/main.ts')], outfile: join(out, 'main.mjs'), format: 'esm',
    define: { __TIMER__: JSON.stringify(timer) } })
  await build({ ...shared, entryPoints: [join(root, 'src/preload.ts')], outfile: join(out, 'preload.cjs'), format: 'cjs' })
  await add(lobby, join(out, 'lobby'))
  await cp(join(root, 'icon/icon.png'), join(out, 'icon.png'))
  // Electron brings the notices for itself and Chromium, beside the program.
  await cp(join(root, '../LICENSE'), join(out, 'LICENSE'))
  const { name, productName, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await writeFile(join(out, 'package.json'), JSON.stringify({ name, productName, version, type: 'module', main: 'main.mjs' }))
}

/** Stage a release for this app, from the root dist folder unless another one is given. */
export async function buildApp({ dist = join(root, '../dist'), timer } = {}) {
  const app = join(root, 'build/app')
  // The root build decides which files belong to a release and refuses any that differ from the sources.
  const { tsImport } = await import('tsx/esm/api')
  const { stageDesktop } = await tsImport('../../scripts/release.ts', import.meta.url)
  await stage(resolve(dist), app, { timer, add: (from, to) => stageDesktop(to, from, console.log) })
  return app
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { dist: { type: 'string' } } })
  await claim('app')
  await buildApp(values)
}
