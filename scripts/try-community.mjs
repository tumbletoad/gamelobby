import { join } from 'node:path'
import { tryCommunity } from './community-terminal.ts'

const [mode, extra] = process.argv.slice(2)
if (!process.stdin.isTTY || !process.stdout.isTTY || extra !== undefined || mode !== undefined && mode !== '--open') {
  console.error('Use an interactive terminal to run node --import tsx scripts/try-community.mjs [--open]')
  process.exitCode = 1
} else {
  const quit = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => quit.abort())
  const root = join(import.meta.dirname, '..')
  if (!await tryCommunity(root, mode === '--open', process.stdin, console.log, quit.signal)) process.exitCode = 1
}
