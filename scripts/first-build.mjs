import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import fs, { cp, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { claimBuild } from '../shared/build.ts'
import { claim } from '../desktop/scripts/claim.mjs'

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

const desktopPath = join('desktop', 'out', `GameLobby-${process.platform}-${process.arch}`)

function installed(root, relative) {
  const output = join(root, relative)
  const info = lstatSync(output, { throwIfNoEntry: false })
  if (!info) return false
  if (info.isSymbolicLink() || realpathSync.native(output) !== output) {
    throw new Error('Expected a local build folder at ' + output)
  }
  const files = relative === 'dist' ? ['server.mjs', 'catalog.json', 'routes.json', 'worker.mjs'] : process.platform === 'darwin'
    ? ['GameLobby.app/Contents/MacOS/GameLobby', 'GameLobby.app/Contents/Resources/app.asar']
    : [process.platform === 'win32' ? 'GameLobby.exe' : 'GameLobby', 'resources/app.asar']
  if (files.every(name => statSync(join(output, name), { throwIfNoEntry: false })?.isFile())) return true
  throw new Error('Incomplete existing folder at ' + output + '. Rename it as a backup and launch again.')
}

async function localFolder(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) {
    await localFolder(dirname(path))
    await mkdir(path)
  } else if (info.isSymbolicLink() || !info.isDirectory() || await realpath(path) !== path) {
    throw new Error('Expected a local output directory at ' + path)
  }
}

async function move(from, to) {
  await localFolder(dirname(to))
  for (let attempt = 0; ; attempt++) {
    if (lstatSync(to, { throwIfNoEntry: false })) throw new Error('Refusing to overwrite ' + to)
    try {
      return await fs.rename(from, to)
    } catch (error) {
      // A file scanner can briefly hold the new executable open on Windows.
      if (attempt >= 16 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      await wait(250)
    }
  }
}

function saved(lobby) {
  // The Windows shortcut can also find a copy built by a different Node
  // architecture. Avoid reporting success while it could still open that copy.
  if (process.platform === 'win32') {
    for (const arch of ['x64', 'arm64', 'ia32']) {
      const other = join(lobby, 'desktop', 'out', 'GameLobby-win32-' + arch)
      if (arch !== process.arch && lstatSync(other, { throwIfNoEntry: false })) {
        throw new Error('Move the other Windows build to a backup folder before updating: ' + other)
      }
    }
  }
  const outputs = [desktopPath, 'dist'].filter(path => installed(lobby, path))
  // Each publish swaps the entire folder. A second update may have finished
  // while this one was compiling, even if the paths and options are unchanged.
  const folders = outputs.map(path => {
    const { dev, ino, birthtimeNs } = lstatSync(join(lobby, path), { bigint: true })
    return `${path}:${dev}:${ino}:${birthtimeNs}`
  }).join('|')
  return { outputs, folders, timer: hasTimer(lobby, outputs) }
}

function hasTimer(lobby, outputs) {
  return process.platform === 'win32' && outputs.includes(desktopPath)
    && existsSync(join(lobby, desktopPath, 'resources', 'gamelobby-timer.exe'))
}

async function replace(lobby, app, audit, previous) {
  const { outputs } = previous
  const current = saved(lobby)
  if (current.folders !== previous.folders || current.timer !== previous.timer) {
    throw new Error('Saved builds changed during setup. Try again.')
  }
  // Keep the old builds outside the temporary tree, including on interruption.
  const backup = await mkdtemp(join(audit, 'previous-'))
  console.log('Keeping previous files in ' + backup)
  const undo = []
  async function transfer(from, to, path) {
    const source = join(from, path), target = join(to, path)
    await move(source, target)
    undo.push(() => move(target, source))
  }
  try {
    for (const path of outputs) await transfer(lobby, backup, path)
    for (const path of outputs) await transfer(app, lobby, path)
  } catch (error) {
    const errors = []
    for (const restore of undo.reverse()) {
      try { await restore() } catch (failure) { errors.push(failure.message) }
    }
    if (errors.length) {
      throw new Error([error.message, ...errors, 'Check the previous files in ' + backup].join('\n'))
    }
    throw new Error('Could not update. The previous builds are in place. Close the app and LAN host.\n' + error.message)
  }
}

async function stage(lobby, arena, outputs, build, previous, withoutTimer = false) {
  const withTimer = !!previous?.timer && !withoutTimer
  const audit = join(lobby, '.audit')
  await mkdir(audit, { recursive: true })
  if (await realpath(audit) !== audit) throw new Error('Expected a local staging directory')
  const work = await mkdtemp(join(audit, 'first-'))
  try {
    const app = join(work, 'gamelobby')
    const game = join(work, 'gamelobby-arena')
    await snapshot(lobby, app, true)
    await snapshot(arena, game)
    // Recompile an optional Windows timer and its receipt from these sources.
    // The previous executable only tells us which package the player chose.
    await build(app, game, outputs.includes(desktopPath), withTimer)
    if (withTimer && !hasTimer(app, outputs)) throw new Error('Missing Windows timer in the new build.')
    for (const path of outputs) {
      if (!installed(app, path)) throw new Error('Missing build in ' + join(app, path))
    }
    // A LAN host or a packager may have started while setup was running.
    // Hold the same claims as the development commands through rollback.
    let releaseApp, releaseHost
    try {
      if (outputs.includes(desktopPath)) {
        const desktop = join(lobby, 'desktop')
        await localFolder(join(desktop, 'build/claims/app'))
        releaseApp = await claim('app', desktop)
      }
      if (outputs.includes('dist')) releaseHost = claimBuild(join(lobby, 'dist'), 'build')
      if (previous) await replace(lobby, app, audit, previous)
      else {
        const [path] = outputs
        if (!installed(lobby, path)) await move(join(app, path), join(lobby, path))
      }
    } finally {
      try { releaseHost?.() } finally { releaseApp?.() }
    }
    for (const path of outputs) console.log('Ready in ' + join(lobby, path))
  } finally {
    if (dirname(await realpath(work)) === audit) await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
}

export async function firstBuild(lobby, arena, desktop, build) {
  const path = desktop ? desktopPath : 'dist'
  if (!installed(lobby, path)) await stage(lobby, arena, [path], build)
}

export async function updateSaved(lobby, arena, build, { withoutTimer = false } = {}) {
  const previous = saved(lobby)
  if (!previous.outputs.length) throw new Error('No saved copy for this computer. Use a play shortcut first.')
  await stage(lobby, arena, previous.outputs, build, previous, withoutTimer)
}
