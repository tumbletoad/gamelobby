import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GameDefinition, MapDefinition } from '../../sdk/catalog'

const map: MapDefinition = {
  id: 'relay', name: 'Relay', description: 'Score one point per tap.', format: 'Individual',
  image: 'relay.png', minPlayers: 1, maxPlayers: 8, teams: [],
  settings: [{ id: 'goal', label: 'Target', kind: 'number', default: 3, min: 1, max: 8, step: 1 }]
}

export function definition(id = 'signal'): GameDefinition {
  return {
    protocolVersion: 2, id, name: id === 'signal' ? 'Signal' : 'Orbit',
    version: '1.0.0', genre: 'Test', description: 'A two-map test fixture.', image: 'cover.png', controls: 'shooter',
    settings: [{ id: 'practice', label: 'Practice', kind: 'toggle', default: false }],
    playerSettings: [{ id: 'badge', label: 'Badge', kind: 'choice', default: 'sky', options: [
      { value: 'sky', label: 'Sky' }, { value: 'mint', label: 'Mint' }
    ] }],
    localSettings: [
      { id: 'tap', label: 'Tap', kind: 'key', default: 'Space', shared: 'jump' },
      { id: 'volume', label: 'Volume', kind: 'number', min: 0, max: 1, step: 0.1, default: 0.5 },
      { id: 'lean', label: 'Lean', kind: 'key', default: 'KeyL', hold: true, shared: 'crouch' },
      { id: 'aim', label: 'Mouse sensitivity', kind: 'number', min: 0.1, max: 10, step: 0.05, default: 1.25, shared: 'sensitivity' }
    ],
    stats: [{ id: 'taps', label: 'Taps' }],
    maps: [structuredClone(map), { ...structuredClone(map), id: 'double', name: 'Double', image: 'double.png',
      description: 'Score two points per tap.', format: 'Pairs',
      stats: [{ id: 'bonus', label: 'Bonus' }],
      teams: [{ id: 'sun', name: 'Sun', color: '#b41c14' }, { id: 'moon', name: 'Moon', color: '#215898' }] }]
  }
}

// The fixture is built with the same SDK as a real game. It exposes observable
// state in its own document so tests need no special entry point into the lobby.
const core = `
import { connect } from './sdk/index.ts'
globalThis.enter = async map => {
  const session = await connect()
  const { localSettings, match } = session
  const root = document.body.dataset
  session.onStart(() => { root.started = 'true' })
  document.querySelector('#early').onclick = () => session.ready()
  root.game = match.gameId
  root.map = map.id
  if (match.modeId !== undefined) root.mode = match.modeId
  root.local = JSON.stringify(localSettings)
  root.rules = JSON.stringify(match.mapSettings)
  root.player = session.spectator ? 'watches' : JSON.stringify(match.players.find(p => p.id === session.selfId).settings)
  globalThis.beforeAssets?.(session)
  root.core = new TextDecoder().decode(await session.asset('core', 'media/fixture.bin'))
  const [one, two] = await Promise.all([session.asset('map', 'fixture.bin'), session.asset('map', 'fixture.bin')])
  if (one === two) throw Error('Each caller needs its own buffer')
  new Uint8Array(one).fill(0)
  root.side = new TextDecoder().decode(two)
  try { await session.asset('map', '../fixture.bin') } catch { root.denied = 'true' }
  await globalThis.beforeSettings?.(session)
  session.onLocalSettings(settings => {
    root.local = JSON.stringify(settings)
    root.updates = String(Number(root.updates ?? 0) + 1)
  })
  session.onMessage((sender, bytes) => {
    if (bytes.byteOffset || bytes.buffer.byteLength !== 1) throw Error('Unexpected game message offset')
    root.sender = sender
    root.score = bytes[0]
  })
  document.querySelector('#tap').onclick = () => session.send(Uint8Array.of(map.points))
  document.querySelector('#capture').onmousedown = event => {
    event.preventDefault()
    document.body.requestPointerLock()
  }
  document.onkeydown = event => { root.key = event.code }
  document.querySelector('#interrupt').onclick = () => session.failed()
  document.querySelector('#graphics').onclick = () => session.failed('graphics')
  document.querySelector('#crash').onclick = () => { throw Error('Deliberate fixture error') }
  session.ready()
}`

const authority = `
export function createAuthority(match, out) {
  const scores = Object.fromEntries(match.players.map(p => [p.id, 0]))
  const teamScores = {}
  return {
    tickRate: 60,
    tick() { if (out.spectators) out.sendSpectators(Uint8Array.of(Math.max(...Object.values(scores)))) },
    input(id, bytes) {
      if (bytes.length !== 1) return
      const team = match.players.find(p => p.id === id).team
      scores[id] += match.mapId === 'double' ? 2 : 1
      if (team) teamScores[team] = scores[id]
      out.send(Uint8Array.of(scores[id]))
      if (scores[id] >= match.mapSettings.goal) {
        const stats = match.mapId === 'double'
          ? { taps: scores[id] / 2, bonus: scores[id] / 2 }
          : { taps: scores[id] }
        out.finish(scores, teamScores, team || id, { [id]: stats })
      } else out.update(scores, teamScores)
    }
  }
}`

export async function makeFixture(root: string, game: string | GameDefinition = 'signal', loadLast?: string[]) {
  const manifest = typeof game === 'string' ? definition(game) : game
  const { id } = manifest
  if (loadLast) manifest.loadLast = loadLast
  const dist = join(root, 'dist')
  const art = join(dist, 'art')
  await mkdir(join(dist, 'core/media'), { recursive: true })
  await mkdir(art, { recursive: true })
  await writeFile(join(root, 'game.json'), JSON.stringify(manifest))
  await writeFile(join(dist, 'index.html'), '<!DOCTYPE html><body><button id="tap">Tap</button>' +
    '<button id="capture">Capture</button><button id="interrupt">Interrupt</button>' +
    '<button id="graphics">Report graphics</button><button id="early">Report ready</button><button id="crash">Crash</button><!--gamelobby--></body>')
  await build({
    stdin: { contents: core, resolveDir: process.cwd() }, outfile: join(dist, 'core.js'),
    format: 'iife', bundle: true, minify: true
  })
  await writeFile(join(dist, 'core/media/fixture.bin'), id + ' core')
  await writeFile(join(dist, 'authority.mjs'), authority)
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==', 'base64')
  await writeFile(join(art, manifest.image), pixel)
  for (const { id, image } of manifest.maps) {
    await writeFile(join(art, image), pixel)
    await mkdir(join(dist, 'maps', id), { recursive: true })
    await writeFile(join(dist, 'maps', id + '.js'),
      'enter(' + JSON.stringify({ id, points: id === 'relay' ? 1 : 2 }) + ')')
    await writeFile(join(dist, 'maps', id, 'fixture.bin'), id + ' data')
  }
  return { id, root }
}
