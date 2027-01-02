import { once } from 'node:events'
import { createInterface } from 'node:readline/promises'
import type { Readable } from 'node:stream'
import { localCommunity } from './community'

export async function tryCommunity(directory: string, mode: '--open' | '--accounts' | undefined, source: Readable,
    write: (line: string) => void, quit: AbortSignal) {
  // No echo, shell arguments or history for the code and temporary password.
  const input = createInterface({ input: source, terminal: true, historySize: 0 })
  const stop = new AbortController()
  const cancel = () => stop.abort()
  input.on('error', cancel)
  input.once('close', cancel)
  input.once('SIGINT', cancel)
  const signal = AbortSignal.any([quit, stop.signal])
  async function ask(prompt: string) {
    write(prompt)
    return input.question('', { signal })
  }
  let trial: Awaited<ReturnType<typeof localCommunity>> | undefined
  try {
    write('Checking the local release. Press Ctrl+C to stop.')
    const accounts = mode === '--accounts'
    if (accounts) {
      write('Accounts on this computer only. Use a made-up address ending in @example.test. No mail is sent.')
      write('Codes appear here. Keep this terminal private and request one code at a time.')
      write('Try Settings → Account in the lobby. Stopping this trial erases the accounts and their synced settings.')
    }
    trial = await localCommunity(directory, accounts ? digits => {
      if (!signal.aborted) write('Trial sign-in code ' + digits)
    } : undefined)
    signal.throwIfAborted()
    write('Open ' + trial.origin + ' on this computer. Use a test name and create the first party.')
    write('Stay alone and add maps to the queue. Terminal input stays hidden.')
    const prefix = trial.origin + '/#join='
    let prompt = 'Enter your private party code or paste the invitation link. Keep both out of the visitor window.'
    let code: string
    do {
      const entry = (await ask(prompt)).trim()
      code = entry.startsWith(prefix) ? entry.slice(prefix.length) : entry
      prompt = 'Use the eight characters after #join= or paste the link from this lobby.'
    } while (!/^[A-HJ-NP-Z2-9]{8}$/i.test(code))
    // Only a well-formed entry spends the single pairing attempt.
    const rotation = trial.prepare(code.toUpperCase())
    if (!rotation) throw new Error()
    const { gameId, mapId, places } = rotation.info
    write('The rotation starts on ' + gameId + '/' + mapId + ' with room for ' + places + '.')
    let password
    if (accounts) {
      if (await ask('Type LIST to let visitors with a trial account join without a server password.') !== 'LIST') throw new Error()
    } else if (mode === '--open') {
      if (await ask('Type OPEN to let local guests join without a password.') !== 'OPEN') throw new Error()
    } else {
      password = await ask('Enter a temporary test password to list the rotation. Do not reuse a real password.')
      if (!password) throw new Error()
    }
    const ended = await rotation.publish(password, signal)
    password = undefined
    if (!ended || ended.aborted) throw new Error()
    write('Listed locally. Open ' + trial.origin + ' in a separate profile and choose Servers.')
    await once(ended, 'abort', { signal })
    if (!signal.aborted) {
      write('The rotation ended. Private parties can keep playing. Press Ctrl+C to stop the lobby.')
      await once(signal, 'abort')
    }
  } catch (error) {
    if (!signal.aborted) {
      if (trial) write('Could not list this rotation. Start again with a new solo party and check the queue.')
      else if (error instanceof Error && error.message.includes('being published')) {
        write('A build is in progress. Try again when it finishes.')
      } else if (error instanceof Error && error.message.includes('npm run setup')) {
        write('The game tools or SDK changed. Check the packages and run npm run setup again.')
      } else write('Could not start the local trial. Check the game package and run npm run build again.')
      return false
    }
  } finally {
    try { input.close() }
    finally { await trial?.close() }
    write('Local trial stopped.')
  }
  return true
}
