import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Keep --only for individual party scenarios. The full run opens one browser
// at a time, including the interaction checks with their own fixtures.
const args = process.argv.slice(2)
function run(...args) {
  const { status, error } = spawnSync(process.execPath, args, {
    cwd: join(import.meta.dirname, '../..'), stdio: 'inherit', windowsHide: true
  })
  if (error) throw error
  if (status !== 0) process.exit(status ?? 1)
}
run('--import', 'tsx', 'tests/app/lobby.ts', ...args)
if (!args.some(arg => arg.startsWith('--only='))) {
  run('tests/app/confirm.mjs')
  run('tests/app/slow.mjs')
}
