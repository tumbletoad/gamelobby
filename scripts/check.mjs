import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { firstBuild, updateSaved } from './first-build.mjs'

const npm = process.env.npm_execpath
const play = process.argv.includes('--play')
const update = process.argv.includes('--update')
const withDesktop = process.argv.includes('--desktop')
const lobby = realpathSync.native(join(import.meta.dirname, '..'))
const arena = join(lobby, '..', 'gamelobby-arena')
const guide = 'Get both projects from playtest/second-edition. See Build from source in README.md.'

// Check the files that will actually be built, before npm ci touches either project.
function checkEdition(app, game) {
  const expected = JSON.parse(readFileSync(join(app, 'sdk/game.schema.json'), 'utf8')).properties.protocolVersion.const
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(game, 'game.json'), 'utf8'))
  } catch {
    throw new Error('Could not read game.json in gamelobby-arena. ' + guide)
  }
  if (manifest?.id !== 'arena' || manifest.protocolVersion !== expected) {
    throw new Error('GameLobby and Arena are from different editions. ' + guide)
  }
}

async function run(cwd, ...args) {
  const cmd = spawn(process.execPath, [npm, ...args], { cwd, stdio: 'inherit' })
  const code = await new Promise((resolve, reject) => {
    cmd.once('error', reject)
    cmd.once('exit', resolve)
  })
  if (code !== 0) throw new Error(`npm ${args.join(' ')} failed in ${cwd}`)
}

// Build tools include esbuild's platform binary in the locked optional packages.
// Install those files without running dependency lifecycle scripts.
const install = ['ci', '--ignore-scripts', '--include=dev', '--include=optional', '--no-fund', '--no-audit']

async function build(app, game, desktopBuild, withTimer = false) {
  checkEdition(app, game)
  for (const project of [game, app]) {
    await run(project, ...install)
    // The player build still type-checks and validates the finished package.
    // Development setup and CI also run both repositories' test suites.
    if (!play && !update) await run(project, 'test')
    await run(project, 'run', 'build')
  }
  if (desktopBuild) {
    const desktop = join(app, 'desktop')
    await run(desktop, ...install)
    if (withTimer) {
      console.log('Rebuilding the Windows timer.')
      try {
        await run(desktop, 'run', 'package', '--', '--with-timer')
      } catch (error) {
        throw new Error(error.message + '\nTo use the standard clock instead, run npm run update:play -- --without-timer')
      }
    } else await run(desktop, 'run', 'package')
  }
}

try {
  if (!existsSync(arena)) throw new Error('GameLobby needs a folder named gamelobby-arena beside gamelobby. ' + guide)
  if (update) {
    await updateSaved(lobby, arena, build, { withoutTimer: process.argv.includes('--without-timer') })
  } else if (play) await firstBuild(lobby, arena, withDesktop, build)
  else await build(lobby, arena, withDesktop)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
