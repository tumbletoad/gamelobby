import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { claimBuild } from '../shared/build'
import { verifyRelease } from './release'

/** Prepare and check the new host before taking the current one out of service. */
export async function publishHost(directory: string, prepare: (path: string) => Promise<unknown>) {
  const root = await realpath(directory)
  const dist = join(root, 'dist')
  const audit = join(root, '.audit')
  await mkdir(audit, { recursive: true })
  if (await realpath(audit) !== audit) throw new Error('Expected a local staging directory')
  const temp = await mkdtemp(join(audit, 'build-'))
  const next = join(temp, 'next')
  const previous = join(temp, 'previous')
  let preserveBackup = false
  let release: ReturnType<typeof claimBuild>
  try {
    await prepare(next)
    const catalog = await verifyRelease(next)
    release = claimBuild(dist, 'build')
    // Keep the last working build until validation and packaging both succeed.
    const current = await realpath(dist).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (current && current !== dist) throw new Error('Expected a local dist directory')
    if (current) await rename(dist, previous)
    try {
      await rename(next, dist)
    } catch (error) {
      if (current) {
        try {
          await rename(previous, dist)
        } catch (restore) {
          preserveBackup = true
          throw new AggregateError([error, restore], 'Could not restore dist. Previous build saved at ' + previous)
        }
      }
      throw error
    }
    return catalog
  } finally {
    release?.()
    if (!preserveBackup && dirname(await realpath(temp)) === audit) await rm(temp, { recursive: true, force: true })
  }
}
