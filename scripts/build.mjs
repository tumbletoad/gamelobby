import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { stage } from './stage.ts'
import { claimBuild } from '../shared/build.ts'

// Only this build-time list can add code to the local game host.
const games = [{ id: 'arena', root: resolve('../gamelobby-arena'), sdk: true }]
const root = await realpath('.')
const dist = join(root, 'dist')
const audit = join(root, '.audit')
await mkdir(audit, { recursive: true })
if (await realpath(audit) !== audit) throw new Error('Expected a local staging directory')
const temp = await mkdtemp(join(audit, 'build-'))
const next = join(temp, 'next')
const previous = join(temp, 'previous')
let preserveBackup = false
let release
try {
  const catalog = await stage(next, games)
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
  for (const game of catalog.games) {
    console.log(`${game.name} core: ${game.coreBytes} bytes`)
    for (const map of game.maps) console.log(`  ${map.name}: ${map.bytes} bytes`)
  }
} finally {
  release?.()
  if (!preserveBackup && dirname(await realpath(temp)) === audit) await rm(temp, { recursive: true, force: true })
}
