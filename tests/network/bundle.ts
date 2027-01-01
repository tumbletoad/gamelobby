import { build } from 'esbuild'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { attachRooms } from '../../server/rooms.ts'

/** Build the real worker and room service in a private directory, independent of the active game build. */
export async function bundleHost() {
  const root = await realpath('.')
  const audit = join(root, '.audit')
  await mkdir(audit, { recursive: true })
  if (await realpath(audit) !== audit) throw new Error('Tests require a local audit directory.')
  const dir = await mkdtemp(join(audit, 'network-host-'))
  const cleanup = async () => {
    if (dirname(await realpath(dir)) === audit) await rm(dir, { recursive: true })
  }
  try {
    await build({
      bundle: true, minify: true, platform: 'node', target: 'node22', format: 'esm',
      entryPoints: { rooms: 'server/rooms.ts', worker: 'server/worker.ts', authority: 'tests/network/fixture.ts' },
      outdir: dir, outExtension: { '.js': '.mjs' }, external: ['ws']
    })
    const { attachRooms: attach }: { attachRooms: typeof attachRooms } =
      await import(pathToFileURL(join(dir, 'rooms.mjs')).href)
    return { attach, authority: pathToFileURL(join(dir, 'authority.mjs')), cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
