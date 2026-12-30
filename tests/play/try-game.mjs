import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { stage } from '../../scripts/stage.ts'
import { localHost } from '../host.mjs'
import { openParty } from './party.mjs'

const usage = [
  'npm run try:game -- <folder> --trust-game <game ID> [<folder> --trust-game <game ID> ...] [--players <1–4> [--map <map ID>]]',
  'Run only SDK games you wrote or reviewed. The host code can access your computer.',
  'Use npm run check:game to inspect a build without running it.',
  'Without --players, open the printed address in a browser. Automatic players use Chrome and start on the first game.'
].join('\n')

async function tryGame() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'trust-game': { type: 'string', multiple: true }, players: { type: 'string' }, map: { type: 'string' }, help: { type: 'boolean' }
  } })
  if (values.help) return console.log(usage)
  const ids = values['trust-game'] ?? []
  if (!ids.length || ids.length !== positionals.length || ids.some(id => !id)) throw new Error(usage)
  const registrations = positionals.map((folder, i) => ({ id: ids[i], root: resolve(folder), sdk: true }))
  if (values.players !== undefined && !/^[1-4]$/.test(values.players)) {
    throw new Error('Use --players with a number from 1 to 4, or open your own browser windows.')
  }
  const count = Number(values.players ?? 0)
  if (values.map !== undefined && !count) throw new Error('Use --map with --players or choose a map in the lobby.')

  const parent = await realpath(tmpdir())
  const out = await mkdtemp(join(parent, 'gamelobby-try-'))
  let server, browser, finish
  let stopped = false, lostHost = false
  const done = new Promise(resolve => {
    finish = () => { stopped = true; resolve() }
  })
  // npm and the terminal may both signal the child. Keep handling signals
  // until the browser and host are gone and the temporary files are removed.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  if (process.connected) signals.push('disconnect')
  for (const signal of signals) process.on(signal, finish)
  try {
    // Each folder needs an explicit ID. Check all of them before listening.
    // Never edit the regular release or take a registration from a link.
    const { games: [game] } = await stage(out, registrations)
    const index = values.map === undefined ? 0 : game.maps.findIndex(map => map.id === values.map)
    if (index < 0) throw new Error('Unknown map. Choose ' + game.maps.map(m => m.id).join(', '))
    const map = game.maps[index]
    if (count > map.maxPlayers) throw new Error(map.name + ' allows at most ' + map.maxPlayers + ' players')
    if (stopped) return
    server = await localHost(out)
    console.log('Private test on this computer only. Press Ctrl+C to stop.\n' + server.base)
    server.exited.then(() => {
      if (!stopped) { lostHost = true; finish() }
    })
    if (count && !stopped) {
      // Always finish acquiring the browser, even on an early signal, so
      // finally owns it. Closing it interrupts any visits still in progress.
      browser = await chromium.launch({ channel: 'chrome', headless: false, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
      browser.once('disconnected', finish)
      const pages = !stopped && await Promise.race([openParty(browser, server.base, index, count), done])
      if (pages) {
        const closed = () => { if (pages.every(p => p.isClosed())) finish() }
        for (const page of pages) page.once('close', closed)
        closed()
        console.log('Player 1 hosts ' + map.name + '. Choose your settings and select Launch.')
      }
    }
    await done
    if (lostHost) throw new Error('The local test host stopped.')
  } catch (error) {
    // A terminal interrupt can reach the compiler before packaging finishes.
    if (!stopped || lostHost) {
      if (error.code === 'ENOENT') {
        for (const { id, root } of registrations) {
          if (error.path === join(root, 'game.json')) {
            throw new Error('Choose the ' + id + ' game folder containing game.json.')
          }
          if (error.path === join(root, 'dist', 'index.html')) {
            throw new Error('Build ' + id + ' first. The game folder needs dist/index.html.')
          }
        }
      }
      throw error
    }
  } finally {
    finish()
    try {
      await browser?.close()
    } finally {
      await server?.close()
      if (dirname(await realpath(out)) === parent) await rm(out, { recursive: true, force: true, maxRetries: 3 })
      for (const signal of signals) process.off(signal, finish)
    }
  }
}

tryGame().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
