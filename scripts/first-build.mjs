import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

// A player may start from the same checkouts as a running editor or dev server.
// In a checkout, use one committed version even during a build or a file save.
async function snapshot(source, target, excludeParties = false) {
  await mkdir(target)
  if (existsSync(join(source, '.git'))) {
    const file = target + '.tar'
    execFileSync('git', ['archive', '--output', file, 'HEAD'], { cwd: source, windowsHide: true })
    // GNU tar interprets a drive letter in the archive name as a remote host.
    execFileSync('tar', ['-xf', basename(file), '-C', basename(target)], { cwd: dirname(target), windowsHide: true })
    await rm(file)
    return
  }

  // Also accept unpacked sources, without requiring Git. Leave local output,
  // links to other folders, and machine-specific settings in place.
  const generated = new Set(['node_modules', 'build', 'out', 'dist', 'internet.json', 'coverage', 'test-results', 'playwright-report'])
  const filter = path => {
    const name = basename(path).toLowerCase()
    return !name.startsWith('.') && !generated.has(name) && !/\.(log|pem|pfx)$/.test(name) && !lstatSync(path).isSymbolicLink()
  }
  for (const name of await readdir(source)) {
    if (excludeParties && name.toLowerCase() === 'parties') continue
    const path = join(source, name)
    if (filter(path)) await cp(path, join(target, name), { recursive: true, filter })
  }
}

// Another launch may have finished first. Use its complete copy and never
// replace a directory that is already here, even if it is empty.
function installed(output, desktop) {
  if (!existsSync(output)) return false
  const files = !desktop ? ['server.mjs', 'catalog.json', 'routes.json', 'worker.mjs'] : process.platform === 'darwin'
    ? ['GameLobby.app/Contents/MacOS/GameLobby', 'GameLobby.app/Contents/Resources/app.asar']
    : [process.platform === 'win32' ? 'GameLobby.exe' : 'GameLobby', 'resources/app.asar']
  if (files.every(name => statSync(join(output, name), { throwIfNoEntry: false })?.isFile())) return true
  throw new Error('Incomplete existing folder at ' + output + '. Rename it as a backup and launch again.')
}

async function publish(source, output, desktop) {
  if (!installed(source, desktop)) throw new Error('Missing build in ' + source)
  await mkdir(dirname(output), { recursive: true })
  if (await realpath(dirname(output)) !== dirname(output)) throw new Error('Expected a local output directory')
  for (let attempt = 0; !installed(output, desktop); attempt++) {
    try {
      await rename(source, output)
      return
    } catch (error) {
      // A file scanner can briefly hold the new executable open on Windows.
      if (installed(output, desktop)) return
      if (attempt >= 16 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      await wait(250)
    }
  }
}

export async function firstBuild(lobby, arena, desktop, build) {
  const relative = desktop ? join('desktop', 'out', `GameLobby-${process.platform}-${process.arch}`) : 'dist'
  const output = join(lobby, relative)
  if (installed(output, desktop)) return
  const audit = join(lobby, '.audit')
  await mkdir(audit, { recursive: true })
  if (await realpath(audit) !== audit) throw new Error('Expected a local staging directory')
  const work = await mkdtemp(join(audit, 'first-'))
  try {
    const app = join(work, 'gamelobby')
    const game = join(work, 'gamelobby-arena')
    await snapshot(lobby, app, true)
    await snapshot(arena, game)
    await build(app, game)
    await publish(join(app, relative), output, desktop)
    console.log('Ready in ' + output)
  } finally {
    if (dirname(await realpath(work)) === audit) await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
}
