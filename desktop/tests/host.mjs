// Runs a real app out of sight as a party host, so a test on this or another computer can join it.
// node tests/host.mjs [--lan] [--players=2] [--minutes=10] [--port=4201] [--app=folder]
// It prints one JSON line per event. The first carries the invitation. It stops after --minutes, on Ctrl+C or when stdin closes.
// --lan opens the party to the whole network and can raise the system's firewall question.
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: options } = parseArgs({ options: {
  lan: { type: 'boolean', default: false }, players: { type: 'string', default: '0' },
  minutes: { type: 'string', default: '10' }, port: { type: 'string' }, app: { type: 'string' }
} })
const players = Number(options.players)
const minutes = Number(options.minutes)
if (!Number.isInteger(players) || !(minutes > 0 && minutes <= 120)) throw new Error('Use whole --players and 1 to 120 --minutes.')

const folder = resolve(options.app ?? join(import.meta.dirname, `../out/GameLobby-${process.platform}-${process.arch}`))
const binary = join(folder, { win32: 'GameLobby.exe', darwin: 'GameLobby.app/Contents/MacOS/GameLobby', linux: 'GameLobby' }[process.platform])
if (!existsSync(binary)) throw new Error(`No packaged app at ${binary}. Run npm run package first.`)

const work = await mkdtemp(join(tmpdir(), 'gamelobby-host-'))
await mkdir(join(work, 'shots'))
Object.assign(process.env, { GAMELOBBY_COMMAND: JSON.stringify([binary]), GAMELOBBY_WORK: work })
const { launch } = await import('./app.mjs')
const say = event => console.log(JSON.stringify(event))

const over = new Promise(done => {
  setTimeout(done, minutes * 60_000, 'time')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => done('signal'))
  process.stdin.once('end', () => done('stdin')).once('error', () => {}).resume()
})
const app = await launch({ env: {
  GAMELOBBY_SHARE_HOST: options.lan ? '0.0.0.0' : '127.0.0.1', GAMELOBBY_SHARE_PORT: options.port ?? (options.lan ? '4201' : '0')
} })

async function host() {
  const { page } = await app.attach()
  await page.getByLabel('Your name').fill('Host')
  await page.getByRole('button', { name: 'Create party', exact: true }).first().click()
  await page.getByRole('switch', { name: 'Open to your network' }).check()
  // A computer without a network shows no link, but loopback still works there.
  const { port, addresses } = await (await page.waitForFunction(async () => {
    const sharing = await gamelobby.sharing()
    return sharing.on && sharing.port && sharing
  })).jsonValue()
  if (options.lan && !addresses.length) throw new Error('This computer has no network address to share.')
  const invite = `http://${options.lan ? addresses[0] : '127.0.0.1'}:${port}/${await page.evaluate(() => location.hash)}`
  say({ event: 'ready', invite, ...(options.lan && { addresses }), pid: app.pid })

  // A party of the asked size launches by itself, and the page is read for what a player would see.
  let before = ''
  for (;;) {
    const now = await page.evaluate(() => ({
      players: [...document.querySelectorAll('.board .name')].map(name => name.textContent),
      phase: document.querySelector('.loading .notice') ? 'interrupted' : document.querySelector('.loading') ? 'loading' : document.querySelector('.matchbar') ? 'playing' : 'lobby',
      result: document.querySelector('.board .scores') && document.querySelector('.board h2').textContent
    }))
    const text = JSON.stringify(now)
    if (text !== before) say({ event: 'state', ...now })
    before = text
    if (players && now.phase === 'lobby' && !now.result && now.players.length >= players) {
      await page.getByRole('button', { name: 'Launch', exact: true }).click()
    }
    await page.waitForTimeout(250)
  }
}

try {
  const reason = await Promise.race([over, host()])
  say({ event: 'stopped', reason })
} catch (error) {
  say({ event: 'failed', message: error.message })
  process.exitCode = 1
} finally {
  await app.stop()
  await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
process.exit()
