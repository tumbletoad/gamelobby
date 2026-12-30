import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const npm = process.env.npm_execpath
const arena = new URL('../../gamelobby-arena/', import.meta.url)
if (!existsSync(new URL('game.json', arena))) {
  console.error('Clone https://github.com/tumbletoad/gamelobby-arena beside gamelobby first.')
  process.exit(1)
}

async function run(cwd, ...args) {
  const cmd = spawn(process.execPath, [npm, ...args], { cwd, stdio: 'inherit' })
  const code = await new Promise((resolve, reject) => {
    cmd.once('error', reject)
    cmd.once('exit', resolve)
  })
  if (code !== 0) process.exit(code ?? 1)
}

for (const project of [arena, new URL('../', import.meta.url)]) {
  await run(project, 'ci', '--no-fund', '--no-audit')
  await run(project, 'test')
  await run(project, 'run', 'build')
}

if (process.argv.includes('--desktop')) {
  const desktop = new URL('../desktop/', import.meta.url)
  await run(desktop, 'ci', '--no-fund', '--no-audit')
  await run(desktop, 'run', 'package')
}
