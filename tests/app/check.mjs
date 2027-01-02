import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:os'
import { join } from 'node:path'

// Keep --only for individual party scenarios. The full run opens one browser
// at a time, including the interaction checks with their own fixtures.
const args = process.argv.slice(2)
let child, signalled
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => {
  signalled ??= signal
  // The check cleans up and this waits for it. On Windows a passed on signal would end it on the spot,
  // and its console has told it already.
  if (process.platform !== 'win32') child?.kill(signal)
})
function leave(code) {
  process.exit(signalled ? 128 + constants.signals[signalled] : code)
}
async function run(...args) {
  if (signalled) leave()
  child = spawn(process.execPath, args, {
    cwd: join(import.meta.dirname, '../..'), stdio: 'inherit', windowsHide: true
  })
  const [code] = await once(child, 'exit')
  child = undefined
  if (signalled || code !== 0) leave(code ?? 1)
}
await run('--import', 'tsx', 'tests/app/lobby.ts', ...args)
if (!args.some(arg => arg.startsWith('--only='))) {
  await run('tests/app/confirm.mjs')
  await run('tests/app/slow.mjs')
  await run('--import', 'tsx', 'tests/app/servers.mjs')
  await run('--import', 'tsx', 'tests/app/asked.ts')
}
