// Run from the exported folder with Node.js 22.19 or later.
import { parseArgs } from 'node:util'

try {
  const { values } = parseArgs({ options: { lan: { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('Run node play.mjs for this computer. Add --lan to share on a trusted local network. Press Ctrl+C to stop.')
  } else {
    // Sharing always needs an explicit choice on this run.
    process.env.HOST = values.lan ? '0.0.0.0' : '127.0.0.1'
    delete process.env.GAMELOBBY_HOSTS
    await import('./dist/server.mjs')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
