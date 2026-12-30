import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { stageRelay } from './release.ts'

// A new directory per build lets an operator keep a running release intact.
const { values } = parseArgs({ options: { dist: { type: 'string', default: 'dist' } } })
const root = await realpath('.')
const folder = join(root, 'relay/out')
await mkdir(folder, { recursive: true })
if (await realpath(folder) !== folder) throw new Error('Expected a local output directory')
const temp = await mkdtemp(join(folder, '.building-'))
try {
  const { revision } = await stageRelay(temp, resolve(values.dist))
  const release = join(folder, revision.slice(0, 12) + '-' + temp.slice(-6))
  await rename(temp, release)
  console.log('Relay bundle:', release)
  console.log('Catalog revision:', revision)
} catch (error) {
  if (dirname(await realpath(temp)) === folder) await rm(temp, { recursive: true, force: true })
  throw error
}
