import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { gameBrowserArgs, testChannel } from './chromium.ts'
import { reviewedGames, stageReviewed } from '../../scripts/reviewed-games.ts'
import { localHost } from '../host.mjs'
import { openParty } from './party.mjs'
import { verifyGame } from './verify-game.mjs'

const usage = [
  'npm run try:game -- <folder> --trust-game <game ID> [<folder> --trust-game <game ID> ...] [--players <1–4>] [--map <map ID>] [--verify]',
  'Run only SDK games you wrote or reviewed. The host code can access your computer.',
  'Use npm run check:game to inspect a build without running it.',
  'Use --players for Chrome windows on the first game, or open the printed address yourself.',
  'Use --verify to check two launches in headless Chrome and exit. It defaults to two players.'
].join('\n')

async function tryGame() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'trust-game': { type: 'string', multiple: true }, players: { type: 'string' }, map: { type: 'string' }, verify: { type: 'boolean' }, help: { type: 'boolean' }
  } })
  if (values.help) return console.log(usage)
  const registrations = reviewedGames(positionals, values['trust-game'], usage)
  if (values.players !== undefined && !/^[1-4]$/.test(values.players)) {
    throw new Error('Use --players with a number from 1 to 4, or open your own browser windows.')
  }
  const count = Number(values.players ?? (values.verify ? 2 : 0))
  if (values.map !== undefined && !count) throw new Error('Use --map with --players or --verify, or choose a map in the lobby.')

  const parent = await realpath(tmpdir())
  const out = await mkdtemp(join(parent, 'gamelobby-try-'))
  let server, browser, finish
  let stopped = false, lostHost = false
  const done = new Promise(resolve => {
    finish = () => { stopped = true; resolve() }
  })
  function interrupted() {
    if (stopped && values.verify) throw new Error(lostHost ? 'The local test host stopped.' : 'Verification interrupted.')
    return stopped
  }
  // npm and the terminal may both signal the child. Keep handling signals
  // until the browser and host are gone and the temporary files are removed.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  if (process.connected) signals.push('disconnect')
  for (const signal of signals) process.on(signal, finish)
  try {
    // Each folder needs an explicit ID. Check all of them before listening.
    // Never edit the regular release or take a registration from a link.
    const catalog = await stageReviewed(out, registrations)
    const [game] = catalog.games
    const index = values.map === undefined ? 0 : game.maps.findIndex(map => map.id === values.map)
    if (index < 0) throw new Error('Unknown map. Choose ' + game.maps.map(m => m.id).join(', '))
    const map = game.maps[index]
    if (values.verify && count < map.minPlayers) throw new Error(map.name + ' needs at least ' + map.minPlayers + ' players')
    if (count > map.maxPlayers) throw new Error(map.name + ' allows at most ' + map.maxPlayers + ' players')
    if (interrupted()) return
    server = await localHost(out, values.verify)
    if (!values.verify) console.log('Private test on this computer only. Press Ctrl+C to stop.\n' + server.base)
    server.exited.then(() => {
      if (!stopped) { lostHost = true; finish() }
    })
    if (count && !interrupted()) {
      // Always finish acquiring the browser, even on an early signal, so
      // finally owns it. Closing it interrupts any visits still in progress.
      browser = await chromium.launch({
        channel: values.verify ? testChannel() : 'chrome', headless: !!values.verify,
        args: values.verify ? gameBrowserArgs() : [],
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false
      })
      browser.once('disconnected', finish)
      if (interrupted()) return
      if (values.verify) {
        const checked = await Promise.race([verifyGame(browser, server, catalog, index, count), done])
        if (!interrupted()) console.log('PASS', checked)
        return
      }
      const pages = await Promise.race([openParty(browser, server.base, index, count), done])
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
    if (values.verify || !stopped || lostHost) throw error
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
