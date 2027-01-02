import { join } from 'node:path'
import { tryCommunity } from './community-terminal.ts'

const [mode, extra] = process.argv.slice(2)
if (!process.stdin.isTTY || !process.stdout.isTTY || extra !== undefined ||
    mode !== undefined && mode !== '--open' && mode !== '--accounts') {
  console.error('Use an interactive terminal to run node --import tsx scripts/try-community.mjs [--open | --accounts]')
  process.exitCode = 1
} else {
  const quit = new AbortController()
  const stop = () => quit.abort()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop)
  // Both the shell and the terminal can send a hangup while the checked copy is being removed.
  process.on('SIGHUP', stop)
  // A terminal can disappear while readline restores input or the last message is being written.
  process.stdin.on('error', stop)
  process.stdout.on('error', stop)
  const root = join(import.meta.dirname, '..')
  const write = line => { if (!quit.signal.aborted) console.log(line) }
  if (!await tryCommunity(root, mode, process.stdin, write, quit.signal)) process.exitCode = 1
}
