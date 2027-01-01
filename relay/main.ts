import { readSettings } from './operator-settings'
import { listenRelay, SetupError } from './service'

// Stop completely on an unexpected error, and print nothing about it that could be private.
process.on('uncaughtException', () => {
  console.error('The relay stopped after an internal error.')
  process.exit(1)
})

try {
  const [file, ...rest] = process.argv.slice(2)
  if (!file || rest.length) throw new SetupError('Name one settings file: node relay.mjs <absolute path>')
  const relay = await listenRelay(new URL('./', import.meta.url), await readSettings(file))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void relay.close())
  console.log('GameLobby relay  ' + relay.origin + '/')
} catch (error) {
  console.error(error instanceof SetupError ? error.message : 'The relay could not start.')
  process.exitCode = 1
}
