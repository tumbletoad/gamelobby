import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { firstBuild } from './first-build.mjs'

const npm = process.env.npm_execpath
const withDesktop = process.argv.includes('--desktop')
const lobby = realpathSync.native(join(import.meta.dirname, '..'))
const arena = join(lobby, '..', 'gamelobby-arena')
if (!existsSync(join(arena, 'game.json'))) {
  console.error('GameLobby needs a folder named gamelobby-arena beside gamelobby.')
  console.error('Clone https://github.com/tumbletoad/gamelobby-arena or rename the extracted Arena folder.')
  process.exit(1)
}

async function run(cwd, ...args) {
  const cmd = spawn(process.execPath, [npm, ...args], { cwd, stdio: 'inherit' })
  const code = await new Promise((resolve, reject) => {
    cmd.once('error', reject)
    cmd.once('exit', resolve)
  })
  if (code !== 0) throw new Error(`npm ${args.join(' ')} failed in ${cwd}`)
}

async function build(app, game) {
  for (const project of [game, app]) {
    await run(project, 'ci', '--no-fund', '--no-audit')
    await run(project, 'test')
    await run(project, 'run', 'build')
  }
  if (withDesktop) {
    const desktop = join(app, 'desktop')
    await run(desktop, 'ci', '--no-fund', '--no-audit')
    await run(desktop, 'run', 'package')
  }
}

try {
  if (process.argv.includes('--play')) await firstBuild(lobby, arena, withDesktop, build)
  else await build(lobby, arena)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
