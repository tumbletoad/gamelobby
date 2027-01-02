import type { Catalog, Game, GuideSection, Match, Player, Setting, SharedKey } from '../../sdk/index'
import { defaults } from '../../sdk/index'
import type { Room as EmptyRoom, SelectedRoom as Room } from '../../shared/protocol'
import type { Internet } from '../../desktop/bridge'
import { otherBuild, type State } from '../../web/lobby'
import { isControl } from '../../web/bindings'
import { loadAdvice } from '../../web/rules'
import { firstView } from '../../web/library'
import { signedOut, type AccountView } from '../../web/account'
import { noDocuments, open as openDocument, type Doc, type Place } from '../../web/documents'
import { library } from './shelf'
import { serverName, type ServerListing } from '../../shared/directory'
import type { Proposal } from '../../shared/proposal'
import { anyServer, type Servers } from '../../web/servers'

// Neutral stand-ins, so the gallery never depends on a game's build.
function scene(sky: string, far: string, near: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice"><rect width="1920" height="1080" fill="${sky}"/><circle cx="1180" cy="420" r="170" fill="#fff" opacity=".5"/><path d="M0 760 420 430l300 240 280-300 420 370 500-190v530H0z" fill="${far}"/><path d="M0 900h620V560h90v340h500V640h70v260h640v180H0z" fill="${near}"/></svg>`
  return 'data:image/svg+xml,' + encodeURIComponent(svg)
}

/** A tool as a few shapes, with nothing behind it. */
function tool(color: string, shapes: string): string {
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="${color}">${shapes}</svg>`)
}
const guide: GuideSection[] = [
  { title: 'How a round goes', text: 'Everybody starts with the same Sling. The rest lies around the map and comes back a little after somebody takes it. The bar at the top says what counts here.' },
  { title: 'Gear', text: 'You keep all you pick up. Each piece does two things.', entries: [
    { name: 'Sling', image: tool('#4f8a8b', '<path d="M60 300 330 160l40 60-270 150z"/><circle cx="410" cy="150" r="52" fill="#d9772b"/>'), text: 'Always with you, and good at any distance.', uses: [
      { key: 'fire', text: 'Throws one pebble, straight and fast.' }, { key: 'alternate', text: 'Lobs three at once, over a low wall.' }] },
    { name: 'Bellows', image: tool('#8d6fb0', '<path d="M70 190h190l170 50v40l-170 50H70z"/><path d="M110 150h110v230H110z" fill="#5d4480"/>'), text: 'For corridors. It pushes more than it hurts.', uses: [
      { key: 'fire', text: 'A gust that throws people back.' }, { key: 'alternate', text: 'Pulls a pickup towards you, from up to ten steps away.' }] },
    { name: 'Long glass', image: tool('#c08a2c', '<path d="M50 290 380 170l30 70L80 360z"/><path d="M370 140l70-20 40 110-70 25z" fill="#7d5615"/>'), text: 'One slow, exact shot along a clear line. Move after it, because everyone sees where it came from.', uses: [
      { key: 'fire', text: 'The shot. The next one takes two seconds.' }, { key: 'alternate', text: 'Keep it down to look closer.' }] },
    { name: 'Satchel', text: 'You start with one. Everyone near it gets a warning.', uses: [{ key: 'ram', text: 'Drops it at your feet, or throws it while you run.' }] },
      // One key that does three things, with the longest text in the middle.
      { name: 'Paddle', text: 'In your other hand, always there. The longer you hold, for up to a second, the harder it swings, and the longer until the next one. It turns the painted wheels of a map.', uses: [
        { key: 'ram', text: 'Tap to swat.' },
        { key: 'ram', text: 'Hold and let go to swing. The ground lifts you up, a wall pushes you back, a rival slides, a ball returns where you look, a painted wheel turns.' },
        { key: 'ram', text: 'Hold it beside a gate to close it, even while someone else turns it.' }] }] },
  { title: 'Getting around', entries: [
    { name: 'Hop', text: 'A second hop in the air works once, also off a wall.', uses: [{ key: 'jump', text: 'Hop, and hop again.' }] },
    { name: 'Dash', text: 'Short and quick. It carries you over a gap of five steps.', uses: [{ key: 'dash', text: 'Goes where you move, not where you look.' }] },
    { name: 'Falling', text: 'A fall never hurts. Water does, after a while.' }] },
  { title: 'Worth picking up', entries: [
    { name: 'Lantern', text: 'Shows who is behind the next wall for ten seconds.' },
    { name: 'Patch', text: 'Gives back a quarter of your health.' }] }
]

export const catalog: Catalog = {
  protocolVersion: 2,
  revision: '4f2c9a71d0',
  games: [{
    protocolVersion: 2, id: 'arena', name: 'Arena', version: '2.0.0', genre: 'First-person shooter', coreBytes: 38_400_000,
    description: 'Fast first-person rounds with equal starts, open movement and power you take from the map.',
    image: scene('#a9c4cc', '#5d7f86', '#27434a'), guide,
    settings: [
      { id: 'bots', label: 'Fill with bots up to', description: 'Bots bring a smaller team level, even above this number.', kind: 'number',
        default: 6, min: 0, max: 8, step: 1, unit: 'runners' },
      { id: 'botSkill', label: 'Bot skill', kind: 'choice', default: 'regular', options: [
        { value: 'gentle', label: 'Gentle', description: 'Looks around first and often misses. Good for a first evening.' },
        { value: 'regular', label: 'Regular', description: 'Knows the way and picks up what it passes.' },
        { value: 'fierce', label: 'Fierce', description: 'Rarely misses, leaves a fight it is losing and comes back from behind.' }] }
    ],
    playerSettings: [{ id: 'suit', label: 'Suit pattern', kind: 'choice', default: 'plain', options: [
      { value: 'plain', label: 'Plain' }, { value: 'banded', label: 'Banded' }] }],
    localSettings: [
      { id: 'sensitivity', label: 'Mouse sensitivity', kind: 'number', default: 2, min: 0.1, max: 10, step: 0.1 },
      { id: 'fov', label: 'Field of view', kind: 'number', default: 100, min: 70, max: 130, step: 1, unit: '°' },
      { id: 'volume', label: 'Volume', kind: 'number', default: 80, min: 0, max: 100, step: 5, unit: '%' },
      { id: 'quality', label: 'Picture quality', description: 'Automatic follows your frame rate.', kind: 'choice', default: 'auto', options: [
        { value: 'auto', label: 'Automatic' }, { value: 'high', label: 'High' }, { value: 'low', label: 'Low' }] },
      ...([['forward', 'Move forward', 'KeyW'], ['back', 'Move back', 'KeyS'], ['left', 'Move left', 'KeyA'], ['right', 'Move right', 'KeyD'],
        ['jump', 'Jump', 'Space'], ['dash', 'Dash', 'ShiftLeft'], ['fire', 'Fire', 'Mouse0'], ['alternate', 'Alternate fire', 'Mouse2'],
        ['ram', 'Ram', 'KeyE'], ['next', 'Next weapon', 'WheelDown'], ['previous', 'Previous weapon', 'WheelUp'], ['board', 'Show scores', 'Tab']] as const).map(([id, label, key]) => ({ id, label, kind: 'key' as const, default: key }))
    ],
    inputs: ['keyboard-mouse'], tags: ['Fast', 'Bots', 'Competitive'], platforms: ['windows', 'macos', 'linux'], minutes: [5, 10], developer: 'GameLobby', released: '2026-12-27',
    stats: [{ id: 'kills', label: 'Kills' }, { id: 'deaths', label: 'Deaths' }, { id: 'damage', label: 'Damage' }, { id: 'accuracy', label: 'Accuracy', format: 'percent' }],
    maps: [
      { id: 'sluice', name: 'Sluice', format: 'Two teams', minPlayers: 1, maxPlayers: 8, bytes: 21_300_000,
        teamBalance: { target: 'equal', fill: 'bots' }, teamScoreLabel: 'Floods',
        description: 'Work the gates of a tidal lock. Your water level is your score.', image: scene('#b9d3d2', '#4f8a8b', '#1f4a50'),
        stats: [{ id: 'turns', label: 'Winch turns' }],
        guide: [{ title: 'Raise your water', text: 'Each side has a basin. Open the gates on your side and close theirs. The first basin that runs over wins the flood.' },
          { title: 'Good to know', entries: [{ name: 'Gates', text: 'Stand beside one and turn it. Two people turn twice as fast.', uses: [{ key: 'ram', text: 'Turns the gate while you stand still.' }] },
            { name: 'High water', text: 'Covers the low tunnel and floats a raft up to the gallery.' }] }],
        teams: [{ id: 'ebb', name: 'Ebb', color: '#d9772b' }, { id: 'flood', name: 'Flood', color: '#2b7fc4' }],
        settings: [
          { id: 'minutes', label: 'Time limit', kind: 'number', default: 10, min: 5, max: 20, step: 1, unit: 'min' },
          { id: 'tide', label: 'Turning tide', description: 'The lock changes direction halfway.', kind: 'toggle', default: true }] },
      { id: 'heliostat', name: 'Heliostat', format: 'Free for all', minPlayers: 1, maxPlayers: 8, bytes: 24_900_000,
        stats: [{ id: 'held', label: 'Light seconds' }],
        guide: [{ title: 'Hold the light', text: 'You score a point for each second you stand in the light alone. It moves on twice a minute, and the floor shows where to.' }],
        description: 'A shaft of sunlight sweeps a solar furnace. Hold the light and keep out of the focus.', image: scene('#ead7ae', '#bf8f55', '#5b3b27'),
        teams: [], fill: 'bots', settings: [{ id: 'limit', label: 'Score limit', kind: 'number', default: 25, min: 10, max: 50, step: 5 }] }
    ]
  }]
}

const game = catalog.games[0]!
const names = ['Morgan', 'River', 'Kit', 'Ash', 'Wilhelmina Oosterhuis-V.', 'Sol', 'Noor', 'Jules', 'Juniper', 'Robin', 'Sasha', 'Toni']
const people = (count: number, teams = true): Player[] => names.slice(0, count).map((name, index) => ({
  id: `p${index}`, name, team: teams ? (index % 2 ? 'flood' : 'ebb') : null, settings: defaults(game.playerSettings)
}))

function room(count: number, mapId = 'sluice', patch: Partial<Room> = {}): Room {
  const map = game.maps.find(({ id }) => id === mapId)!
  const players = people(count, map.teams.length > 0).map(player => patch.seats?.includes(player.id) === false ? { ...player, team: null } : player)
  return {
    code: 'QK7MX2RD', hostId: 'p0', players, gameId: 'arena', mapId, gameSettings: defaults(game.settings), mapSettings: defaults(map.settings),
    spectators: [], readyUp: [], downloads: {}, autoNext: false, queue: [{ id: 'q0', gameId: 'arena', mapId, addedById: 'p0', addedBy: players[0].name }],
    phase: 'lobby', seats: players.map(p => p.id), match: null, ready: [], disconnected: [], ping: Object.fromEntries(players.map((player, i) => [player.id, i * 9 + 1])),
    scores: {}, teamScores: {}, startedAt: null, result: null, note: '', ...patch, sittingOut: patch.sittingOut ?? patch.spectators ?? []
  }
}
const crowd: Room = (() => {
  const some = room(8), players = Array.from({ length: 27 }, (_, n) => ({ ...some.players[n % 8]!, id: `p${n}`, name: n < 8 ? some.players[n]!.name : `${names[n % 8]!.split(' ')[0]} ${Math.floor(n / 8) + 1}` }))
  return { ...some, players, ping: Object.fromEntries(players.map(({ id }, n) => [id, n * 3 + 1])) }
})()
/** Friends who are together and have not chosen a game. */
const gathering = (count: number): EmptyRoom => {
  const { gameId, mapId, ...rest } = room(count)
  return { ...rest, seats: [], gameSettings: {}, mapSettings: {}, players: people(count, false) }
}
const matchOf = ({ players, hostId, gameId, mapId, modeId, gameSettings, mapSettings }: Room): Match =>
  ({ id: '6d1f3f0c-0b51-4c39-8a0e-000000000001', hostId, players, gameId, mapId, ...modeId && { modeId }, gameSettings, mapSettings })

const scores = { p0: 14, p1: 19, p2: 7, p3: 11 }
const stats = Object.fromEntries(Object.entries(scores).map(([id, n]) => [id, { kills: n, deaths: 20 - n, damage: n * 137, accuracy: 20 + n, turns: n % 5, held: n * 9 }]))

const alone: State = {
  catalog, page: 'games', view: firstView, section: 'general', places: {}, origin: null, before: {}, link: 'offline', room: null, due: null, counted: '', selfId: '', invited: '', waiting: false, pasted: '', inviteUrl: '', hosting: false, problem: '', offer: '', progress: 0, preparation: null, started: false, prepared: false, raw: {}, ahead: null, saving: null, interrupted: null, paused: '', held: false,
  profile: { name: 'Morgan', theme: 'light', fullscreen: true, ahead: 256, favorites: [], games: {} }, rounds: [], recording: true, cleared: false, unsaved: false, cores: [], kept: {}, keptBytes: 0, fleeting: false, ready: '', files: 0, desktop: null, sharing: null, network: '', guide: null, documents: noDocuments, servers: null,
  internet: null, created: false, guest: null, elsewhere: '', going: null, stranded: '', home: null, account: null
}
const inParty = (value: EmptyRoom, patch: Partial<State> = {}): State => ({
  ...alone, page: 'party', link: 'online', room: value, selfId: 'p0', inviteUrl: `http://192.168.1.20:4200/#join=${value.code}`, ...patch
})
const desktop = { version: '0.1.0' } as State['desktop']
const team = room(4)
const waiting = room(6, 'sluice', {
  seats: team.seats, sittingOut: ['p4', 'p5']
})
const organizer = room(5, 'sluice', {
  seats: ['p1', 'p2', 'p3', 'p4'], sittingOut: ['p0']
})
const browserHost: Partial<State> = { inviteUrl: 'http://192.168.1.20:4200/#join=QK7MX2RD' }
const minutes = (n: number) => Date.now() + n * 60_000
/** The longest name of one part a host may have. */
const unbroken = 'a'.repeat(63) + '.example'
const internet: Internet = { operator: 'games.friends-of-the-harbour.example', state: 'off', error: null, links: [], until: null, guests: [] }
const hosting: Partial<State> = { desktop, hosting: true, created: true, sharing: { on: true, addresses: ['192.168.1.20'], port: 4200, error: null } }
const solo = room(4, 'heliostat')
/** Seven players without bots, so the teams cannot be even. */
const odd = room(7, 'sluice', { gameSettings: { ...defaults(game.settings), bots: 0 } })

// A fuller shelf: other genres, more maps and four teams, through the same screens.
const shelf: Catalog = { ...catalog, games: [game,
  ...[['circuit', 'Circuit', 'Racing', '#c9d6df', '#7a8c99', '#2f3e4a'], ['command', 'Command', 'Strategy', '#d8d3c4', '#8f8a72', '#43412f']].map(
    ([id, name, genre, sky, far, near], index) => ({ ...game, id: id!, name: name!, genre: genre!, image: scene(sky!, far!, near!),
      description: index ? 'Command a combined force through contested ground, one ridge at a time. Supplies decide how far you get, and nobody sees the whole map.' : 'Close racing where the surface changes under you.',
      maps: ['Causeway', 'Saltworks', 'Old Harbour', 'Night Freight', 'Quarry'].map((title, n) => ({ ...game.maps[n % 2]!,
        id: `${id}-${n}`, name: title, image: scene(sky!, n % 2 ? far! : near!, n % 2 ? near! : far!), format: n % 2 ? 'Individual' : 'Four teams',
        teams: n % 2 ? [] : ['Amber', 'Teal', 'Violet', 'Stone'].map((team, t) => ({ id: team.toLowerCase(), name: team, color: ['#c98a12', '#13857b', '#7b4fb0', '#6b6f72'][t]! })) })) }))] }
const four: Room = { ...room(7), gameId: 'command', mapId: 'command-0',
  players: people(7).map((player, n) => ({ ...player, team: ['amber', 'teal', 'violet', 'stone'][n % 4]! })) }

// The most teams a bar can meet, with wide initials.
const wharves = Array.from({ length: 20 }, (_, n) => ({ id: `w${n}`, name: `Wharf ${n + 1}`, color: '#4f8a8b' }))
const docks: Room = { ...four, players: four.players.map((player, n) => ({ ...player, team: `w${n}` })) }
const uneven: Room = { ...room(2, 'heliostat'), players: people(2).map((player, n) => ({ ...player, name: ['Wilhelmina Oosterhuis-V.', 'Kit'][n]! })) }
const pair: Room = { ...room(2, 'heliostat'), players: people(2).map((player, n) => ({ ...player, name: ['Wilhelmina Oosterhuis-V.', 'Maximiliaan van den Berg'][n]! })) }

// A first game whose maps take exactly two, four and three.
const sized = (...sizes: number[]) => sizes.map((size, n) => {
  const { maps } = shelf.games[1]!, { id, name, image } = maps[n]!
  return { ...maps[1]!, id, name, image, minPlayers: size, maxPlayers: size }
})
const sizes: Catalog = { ...shelf, games: [{ ...game, maps: sized(2, 4, 3) }, { ...shelf.games[1]!, maps: sized(2, 4) }] }

/** A game that somebody can watch. */
const shown: Catalog = { ...catalog, games: catalog.games.map(game => ({ ...game, spectators: true as const })) }
const sixPlaces: Catalog = { ...shown, games: shown.games.map(game => ({ ...game, maps: game.maps.map(map => ({ ...map, maxPlayers: 6 })) })) }
const full = room(8, 'sluice', { seats: people(6).map(({ id }) => id), sittingOut: ['p7'] })

const watched = matchOf({ ...room(4), players: room(4).players.filter(({ id }) => id !== 'p2') })
/** What five friends still want to play, in the order the host keeps. */
const queued = room(5, 'sluice', { queue: [['sluice', 2], ['heliostat', 0], ['sluice', 1], ['heliostat', 4]].map(([mapId, by], index) => (
  { id: `q${index}`, gameId: 'arena', mapId: String(mapId), addedById: `p${by}`, addedBy: people(5, false)[Number(by)]!.name })) })
const settled: Room = { ...four, result: { match: matchOf(four), scores: { p0: 14 }, teamScores: { amber: 34, teal: 52, violet: 8, stone: 1000 }, winner: 'stone', stats } }
/** The same maps with more ways to play. One of them has only one of the shared modes. */
const sides = game.maps[0]!.teams, target = game.maps[1]!.settings
const everyone = { id: 'deathmatch', name: 'Free-for-all deathmatch', format: 'No teams', description: 'Everyone for themselves on the same routes.', teams: [], fill: 'bots', settings: target }
const together = { id: 'team-deathmatch', name: 'Team deathmatch', format: 'Two teams', description: 'Two teams on the same routes. Bring down the other side.', teams: sides, teamBalance: { target: 'equal' as const, fill: 'bots' }, settings: target }
export const moded: Catalog = { ...catalog, games: [{ ...game, maps: [
  { ...game.maps[0]!, modeName: 'Flood control', modes: [everyone, together] },
  { ...game.maps[1]!, modeName: 'Hold the light', modes: [everyone] }] }] }
const inMode = (count: number, mapId: string, modeId: string | undefined, patch: Partial<Room> = {}): Room => ({
  ...room(count, mapId, { ...modeId && { modeId, mapSettings: defaults(target) }, ...patch }), players: people(count, modeId ? modeId === together.id : mapId === 'sluice') })
const versus = inMode(4, 'sluice', together.id, { modePreference: together.id, teamPolicy: 'keep' })
/** The longest label a map may give its team totals. */
const labelled = (teamScoreLabel: string): Catalog => ({ ...shelf, games: shelf.games.map(item => ({ ...item, maps: item.maps.map(map => ({ ...map, ...map.teams.length && { teamScoreLabel } })) })) })

const rounds = (['won', 'lost', 'practice', 'draw', 'won', 'lost'] as const).map((outcome, n) => ({
  at: Date.UTC(2026, 11, 29 - n, 20, 15), game: n > 3 ? 'Circuit' : 'Arena', map: ['Sluice', 'Heliostat', 'Heliostat', 'Sluice', 'Old Harbour', 'Causeway'][n]!,
  ...n < 2 && { mode: ['Team deathmatch', 'Hold the light'][n] }, outcome, score: 25 - n * 3, stats: n > 3 ? [] : [{ label: 'Kills', value: 25 - n }, { label: 'Deaths', value: 9 + n }, { label: 'Accuracy', value: 31, format: 'percent' as const },
    ...n % 3 ? [] : [{ label: 'Gate turns', value: 3 }, { label: 'Time held', value: 128 }]] }))

// Long words, as other languages have them.
const words: Catalog = { ...catalog, games: [{ ...game, settings: [
  { id: 'speed', label: 'Bewegingssnelheidslimiet', description: 'Geldt voor iedereen.', kind: 'number', default: 250, min: 50, max: 900, step: 50, unit: 'milliseconden' },
  { id: 'pace', label: 'Pace', kind: 'number', default: 250, min: 50, max: 900, step: 50, unit: 'kilometres per game minute' },
  { id: 'order', label: 'Startvolgordebepaling voor nieuwe deelnemers', kind: 'choice', default: 'a', options: [{ value: 'a', label: 'Willekeurig' }] },
  { id: 'late', label: 'Nieuwe deelnemers toelaten tijdens de wedstrijd', kind: 'toggle', default: true },
  ...game.settings] }] }
const bots = ['Wolfram Winterwarmbloed W', 'Mimosa', 'Wendelmoet Wijdewormer Wm'].map((name, n) => ({ id: `bot-${n}`, name, team: null }))
const botScores = { 'bot-0': 31, 'bot-1': 28, 'bot-2': 22 }

/** A shelf that somebody has used for a while. */
const many = library(catalog.games)
const size = (id: string, count: number) => {
  const { coreBytes, maps } = many.games.find(game => game.id === id)!
  const own = maps.slice(0, count)
  return { bytes: coreBytes + own.reduce((sum, map) => sum + map.bytes, 0), coreBytes, core: true, maps: own.map(map => map.id), mapBytes: Object.fromEntries(own.map(map => [map.id, map.bytes])) }
}
const day = 86_400_000
const held: State['kept'] = {
  arena: size('arena', 2), 'apex-apricots': size('apex-apricots', 2), cairn: size('cairn', 3),
  'umami-court': size('umami-court', 0), metronome: size('metronome', 1)
}
const away: State['kept'] = { 'salt-road': { bytes: 124_000_000, coreBytes: 40_000_000, core: true, maps: ['harbour'], mapBytes: { harbour: 84_000_000 } }, 'night-bus': { bytes: 60_000_000, coreBytes: 60_000_000, core: true, maps: [], mapBytes: {} } }
const withMaps = (count: number): Catalog => ({ ...catalog, games: [{ ...catalog.games[0]!, maps: Array.from({ length: count }, (_, n) => {
  const { maps } = catalog.games[0]!, map = maps[n % maps.length]!
  return { ...map, id: `${map.id}-${n}`, name: n ? `${map.name} ${n + 1}` : map.name }
}) }] })
const browsing = ({ open, ...view }: Partial<State['view']> & { open?: string } = {}): State => ({
  ...alone, catalog: many, view: { ...firstView, ...view }, ...open && { documents: openDocument(noDocuments, { kind: 'game', id: open }) }, profile: { ...alone.profile, favorites: ['cairn', 'apex-apricots', 'two-keys', 'checkmates', 'arena'] },
  cores: ['arena', 'apex-apricots', 'cairn', 'umami-court', 'metronome'],
  kept: held, keptBytes: Object.values(held).reduce((sum, { bytes }) => sum + bytes, 0),
  rounds: (['Arena', 'Apex & Apricots', 'Cairn', 'Metronome'] as const).map((game, n) => ({ at: Date.now() - [1, 3, 20, 70][n]! * day, game, map: 'Anywhere', outcome: 'won' as const, score: 3, stats: [] }))
})
/** Three shooters that share their controls and one game of another kind. The second has habits and an action of its own, the last one says nothing about its keys. */
const meanings: Record<string, SharedKey> = { dash: 'crouch', ram: 'melee', board: 'scoreboard' }
const calls: Record<string, string> = { dash: 'Slide', alternate: 'Second fire', next: 'Next tool', previous: 'Previous tool' }
const shooter = { ...game, controls: 'shooter' as const, localSettings: [
  ...game.localSettings.filter(({ id }) => id !== 'sensitivity').map((field): Setting => field.id === 'fov' && field.kind === 'number' ? { ...field, shared: 'fieldOfView' }
    : field.kind === 'key' ? { ...field, label: calls[field.id] ?? field.label, shared: meanings[field.id] ?? field.id as SharedKey, ...field.id === 'ram' && { description: 'Shoves the floor, walls, people and machines.' }, ...['forward', 'back', 'left', 'right', 'board'].includes(field.id) && { hold: true as const } } : field),
  { id: 'sensitivity', label: 'Mouse sensitivity', kind: 'number' as const, default: 1.25, min: 0.1, max: 10, step: 0.01, shared: 'sensitivity' as const },
  { id: 'zoom', label: 'Zoom sensitivity', kind: 'number' as const, default: 1, min: 0.1, max: 3, step: 0.01, shared: 'zoomSensitivity' as const },
  { id: 'invert', label: 'Invert vertical look', kind: 'toggle' as const, default: false, shared: 'invertY' as const },
  { id: 'charge', label: 'Throw charge', kind: 'key' as const, default: 'KeyG', shared: 'grenade' as const },
  { id: 'last', label: 'Last tool', kind: 'key' as const, default: 'KeyQ', shared: 'lastWeapon' as const },
  ...['Riveter', 'Breaker', 'Arc', 'Piledriver', 'Plumbline'].map((label, at) => ({ id: `tool${at + 1}`, label, kind: 'key' as const, default: `Digit${at + 1}`, shared: `weapon${at + 1}` as SharedKey }))] }
const foundry = { ...shooter, id: 'foundry', name: 'Foundry Nights', localSettings: [...shooter.localSettings.map((field): Setting => field.id === 'dash' ? { ...field, label: 'Crouch', default: 'KeyC' } as Setting : field),
  { id: 'mark', label: 'Mark a spot', kind: 'key', default: 'KeyT', description: 'Your team sees it through walls.' } as Setting] }
export const tuned: Catalog = { ...shelf, games: [shooter, foundry, { ...shelf.games[1]!, controls: 'racing', localSettings: shooter.localSettings.filter(({ id }) => /forward|back|left|right|jump|volume/.test(id)) }, shelf.games[2]!] }
const tuning = (place: string, games: State['profile']['games'] = {}, patch: Partial<State> = {}): State =>
  ({ ...alone, page: 'settings', catalog: tuned, section: 'controls', places: { controls: place }, profile: { ...alone.profile, games }, ...patch })
/** Long words, every kind of field for both sorts of settings, and as many games to choose from as a large library has. */
const long = 'Umgebungsverdeckungsqualität'
const fields = (kind: string): Setting[] => [
  { id: 'title', label: `${long} ${kind}`, kind: 'choice', default: 'a', description: 'Wird erst nach einem Neustart der Runde übernommen.', options: [{ value: 'a', label: 'Automatisch', description: 'Richtet sich nach der Bildwiederholrate.' }, { value: 'b', label: 'Geschwindigkeitsbegrenzung aufgehoben' }] },
  { id: 'shake', label: 'Bildschirmerschütterung', kind: 'number', default: 1000, min: 0, max: 10_000, step: 10, unit: 'Punkte' },
  { id: 'hints', label: 'Hinweise für neue Spielerinnen und Spieler', kind: 'toggle', default: true, description: 'Nur in den ersten zehn Runden.' },
  { id: 'scale', label: 'Maßstab', kind: 'number', default: 1, min: 0.5, max: 2, step: 0.25 }]
const wordy: Catalog = { ...tuned, games: [...tuned.games, { ...foundry, id: 'wordy', name: 'Donaudampfschifffahrtsgesellschaft', playerSettings: fields('für alle'),
  localSettings: [...fields('auf diesem Gerät'), ...foundry.localSettings.filter(isControl).map(field => ({ ...field, label: `${field.label} Geschwindigkeitsbegrenzung` }))] },
  ...many.games.slice(1, 40).map((game, n): Game => ({ ...game, localSettings: [{ id: 'volume', label: 'Volume', kind: 'number', default: 80, min: 0, max: 100, step: 5, unit: '%' }, { id: 'go', label: 'Go', kind: 'key', default: `Key${String.fromCharCode(65 + n % 26)}` }] }))] }
/** One shooter wants a key for its jump that somebody can hold. */
const holdsJump = { catalog: { ...tuned, games: [shooter, { ...foundry, localSettings: foundry.localSettings.map((field): Setting => field.id === 'jump' ? { ...field, hold: true } as Setting : field) }] } }
/** Jump went to the key that throws in every shooter, and one game keeps a few keys of its own. */
const habits: State['profile']['games'] = { '@mouse': { local: { dpi: 800 } }, '@shooter': { local: { jump: 'KeyG', sensitivity: 1.6, forward: 'KeyE' } },
  arena: { local: { dash: 'Mouse4', fov: 106, invert: true, zoom: 0.82 } }, foundry: { local: { jump: 'Space' } } }
/** Open servers that nobody runs: map, mode, players, watchers and what they ask. */
const open: [string, string | undefined, number, number, string?][] = [
  ['sluice', undefined, 7, 0], ['sluice', 'team-deathmatch', 4, 0], ['heliostat', undefined, 8, 3], ['sluice', 'deathmatch', 6, 0, 'password'],
  ['heliostat', 'deathmatch', 2, 0, 'accountsOnly'], ['heliostat', undefined, 5, 12], ['sluice', undefined, 1, 0],
  // Nobody else can enter, whatever its map still holds.
  ['sluice', undefined, 1, 63]
]
const listed: ServerListing[] = open.map(([mapId, modeId, players, spectators, asks], n) => {
  const { maxPlayers } = game.maps.find(({ id }) => id === mapId)!, id = (n * 7919 + 4099).toString(16).padStart(6, '0').padEnd(32, '0')
  return { id, name: serverName(id), gameId: 'arena', mapId, ...modeId && { modeId }, version: game.version, players: Math.min(players, maxPlayers), places: maxPlayers, space: 64 - players - spectators, spectators, password: asks === 'password', accountsOnly: asks === 'accountsOnly' }
})
/** Whoever has no place on a server now or in the next round sits out. */
const placed = (value: Room): Room => ({ ...value, sittingOut: value.players.map(({ id }) => id).filter(id => !value.seats.includes(id) && !value.publicServer?.waiting.includes(id)) })
/** Inside a server whose rotation has three rounds. Strangers play here, and the first one runs it. */
const visiting = (selfId: string, server: Partial<NonNullable<Room['publicServer']>> = {}, patch: Partial<Room> = {}, more: Partial<State> = {}): State => inParty(placed({
  ...room(6, 'sluice', { autoNext: true, queue: (['sluice', 'heliostat', 'sluice'] as const).map((mapId, n) => ({ id: `q${n}`, gameId: 'arena', mapId, ...n === 2 && { modeId: together.id }, addedById: 'p0', addedBy: people(1)[0]!.name })) }),
  publicServer: { id: listed[0]!.id, places: 8, waiting: [], watchOnly: [], rotating: false, ...server }, ...patch
}), { catalog: moded, selfId, inviteUrl: '', servers: publicly().servers, ...more })
const between = { match: matchOf(room(6, 'heliostat')), scores, teamScores: {}, winner: 'p1', stats }
const publicly = (patch: Partial<Servers> = {}, more: Partial<State> = {}): State => ({ ...alone, catalog: moded, page: 'servers', servers: { gameId: 'arena', list: listed, looking: false, problem: '', filters: anyServer, ...patch }, ...more })
const answers: Proposal['answers'] = { p0: { choice: 'play', access: 'approved' }, p1: { choice: 'pass' }, p2: { choice: 'play', access: 'needed' }, p3: { choice: 'watch', access: 'refused' } }
const proposed = (selfId: string, n: number, answers: Proposal['answers'], more: Partial<State> = {}): State => inParty({ ...room(5, 'heliostat'), proposal: { id: 'plan', server: listed[n]!, expiresAt: 0, answers } }, { selfId, catalog: { ...moded, games: moded.games.map(game => ({ ...game, spectators: true as const })) }, ...more })
/** Arena with the settings that can go along to an account. */
const carried: Catalog = { ...shelf, games: [{ ...game,
  playerSettings: [{ id: 'color', label: 'Armour colour', kind: 'choice', default: 'amber', options: [{ value: 'amber', label: 'Amber' }, { value: 'sky', label: 'Sky' }] }],
  localSettings: [...game.localSettings,
    { id: 'crosshair', label: 'Crosshair', kind: 'choice', default: 'dot-cross', options: [{ value: 'dot-cross', label: 'Dot and cross' }, { value: 'circle', label: 'Circle' }] },
    { id: 'crosshairColor', label: 'Crosshair colour', kind: 'choice', default: 'white', options: [{ value: 'white', label: 'White' }, { value: 'green', label: 'Green' }] },
    ...[['damageNumbers', 'Damage numbers'], ['motion', 'Tool sway and bob'], ['autoSwitch', 'Switch to new tools']].map(([id, label]) => ({ id: id!, label: label!, kind: 'toggle' as const, default: true }))] }, ...shelf.games.slice(1)] }
const account = (patch: Partial<AccountView>, more: Partial<State> = {}): State =>
  ({ ...alone, page: 'settings', section: 'account', catalog: carried, account: { ...signedOut, ...patch }, ...more })
const signedIn = { step: 'in', until: Date.UTC(2026, 11, 29, 20, 15), checked: Date.UTC(2026, 11, 29, 12, 20) } as const
const themed = { id: 'theme', here: 'dark', account: 'light' }
const pick = ({ room, link, selfId, servers }: State) => ({ room, link, selfId, ...servers && { servers } })

/** Opened one after the other, so the last one is in view. */
const documents = (place: Place, ...opened: string[]): State => ({ ...browsing({ tab: 'explore' }),
  documents: opened.reduce((all, key) => { const [kind, id] = key.split('/'); return openDocument(all, { kind, id } as Doc) }, noDocuments),
  profile: { ...browsing().profile, documents: { place } } })

export const states: Record<string, State> = {
  'party-words': inParty({ ...team, gameSettings: { ...team.gameSettings, speed: 250, pace: 250, order: 'a', late: true } }, { catalog: words }),
  'modes-default': inParty(inMode(4, 'sluice', undefined), { ...hosting, catalog: moded }),
  'modes-chosen': inParty(versus, { ...hosting, catalog: moded }),
  'modes-guest': inParty(versus, { catalog: moded, selfId: 'p1' }),
  'modes-fallback': inParty(inMode(4, 'heliostat', undefined, { modePreference: together.id, teamPolicy: 'keep' }), { catalog: moded }),
  'modes-shuffle': inParty(inMode(7, 'sluice', together.id, { modePreference: together.id, teamPolicy: 'shuffle', gameSettings: { ...defaults(game.settings), bots: 0 } }), { catalog: moded }),
  'modes-loading': inParty({ ...versus, phase: 'loading', match: matchOf(versus), ready: ['p1'] }, { catalog: moded, progress: 0.42 }),
  'modes-result': inParty({ ...versus, result: { match: matchOf(versus), scores, teamScores: { ebb: 21, flood: 30 }, winner: 'flood', stats: Object.fromEntries(Object.entries(stats).map(([id, { turns, held, ...own }]) => [id, own])) } }, { catalog: moded }),
  'match-duel': inParty({ ...room(1, 'heliostat', { phase: 'playing', scores: { p0: 14, 'bot-0': 31 }, startedAt: 0, computerPlayers: bots.slice(0, 1) }),
    match: matchOf(room(1, 'heliostat')) }),
  'match-ahead': inParty({ ...solo, phase: 'playing', match: matchOf(solo), scores: { p0: 114, p1: 3, p2: 2, p3: 1, ...Object.fromEntries(Object.keys(botScores).map((id, n) => [id, 109 - n])) }, startedAt: 0, computerPlayers: bots }),
  'match-bots': inParty({ ...solo, phase: 'playing', match: matchOf(solo), scores: { ...scores, ...botScores }, startedAt: 0, computerPlayers: bots }),
  'results-names': inParty({ ...solo, result: { match: matchOf(solo), scores: { ...scores, ...botScores }, teamScores: {}, winner: 'bot-0', computerPlayers: bots,
    stats: { ...stats, 'bot-0': { kills: 31, deaths: 4, accuracy: 41 } } } }),
  history: { ...alone, page: 'history', rounds },
  'history-empty': { ...alone, page: 'history', desktop, recording: false, unsaved: true },
  'history-desktop': { ...alone, page: 'history', desktop, rounds },
  games: alone,
  // The only game of a host, with one map and with many.
  'games-one-map': { ...alone, catalog: withMaps(1) },
  'games-many-maps': { ...alone, catalog: withMaps(12) },
  'games-desktop': { ...alone, desktop },
  'games-other-build': { ...alone, page: 'party', desktop, elsewhere: '192.168.1.20:4201', problem: otherBuild('192.168.1.20:4201') },
  shelf: { ...alone, catalog: shelf },
  'library-home': browsing(),
  'library-home-open': browsing({ open: 'cairn' }),
  'documents-window': documents('window', 'game/cairn', 'guide/arena', 'game/arena'),
  'documents-page': documents('page', 'game/cairn', 'guide/arena', 'game/arena'),
  'documents-side': documents('side', 'game/cairn', 'guide/arena', 'game/arena'),
  'documents-guide-window': documents('window', 'game/arena', 'guide/arena'),
  'documents-guide-page': documents('page', 'game/arena', 'guide/arena'),
  'documents-guide-side': documents('side', 'game/arena', 'guide/arena'),
  // The last one is far down the row.
  'documents-many': documents('window', ...many.games.slice(0, 14).map(({ id }) => `game/${id}`)),
  'documents-alone': { ...documents('side', 'game/arena'), catalog },
  'documents-party': { ...documents('window', 'guide/arena', 'game/apex-apricots'), ...pick(inParty(room(5))) },
  'library-home-party': { ...browsing(), ...pick(inParty(room(5))) },
  // Nothing played, kept or liked yet.
  'library-fresh': { ...alone, catalog: many },
  'library-folded': { ...browsing(), profile: { ...browsing().profile, folded: ['again', 'new'] } },
  'library-one-explore': { ...alone, view: { ...firstView, tab: 'explore' } },
  'library-explore': browsing({ tab: 'explore' }),
  'library-open': browsing({ tab: 'explore', open: 'apex-apricots' }),
  'library-filtered': browsing({ tab: 'explore', seats: 4, minutes: 20, picked: { feature: ['Co-op'], input: ['gamepad', 'touch'] }, sort: 'size' }),
  // One of its maps does not hold that many.
  'library-filtered-open': browsing({ tab: 'explore', open: 'apex-apricots', seats: 8 }),
  'library-nothing': browsing({ tab: 'explore', text: 'racing', seats: 16, picked: { platform: ['ios'] } }),
  'library-favorites': browsing({ tab: 'favorites' }),
  'library-favorites-none': { ...browsing({ tab: 'favorites' }), profile: alone.profile },
  'library-cached': browsing({ tab: 'cached', sort: 'played', down: true }),
  // This browser played other games on another host.
  'library-cached-others': { ...browsing({ tab: 'cached' }), kept: { arena: held.arena!, ...away }, keptBytes: held.arena!.bytes + 184_000_000 },
  'library-fleeting': { ...browsing({ tab: 'cached' }), fleeting: true },
  'library-cached-only-others': { ...browsing({ tab: 'cached' }), cores: [], kept: away, keptBytes: 184_000_000 },
  // One of the maps was stopped halfway.
  'library-cached-open': { ...browsing({ tab: 'cached', sort: 'played', down: true, open: 'apex-apricots' }), kept: { ...held, 'apex-apricots': { ...held['apex-apricots']!, mapBytes: { ...held['apex-apricots']!.mapBytes, 'cider-hill': 9_400_000 } } } },
  'library-saving': { ...browsing({ tab: 'explore', open: 'apex-apricots' }), saving: { gameId: 'apex-apricots', mapId: 'cider-hill', party: false, progress: 0.37, state: 'busy' } },
  'library-saving-all': { ...browsing({ tab: 'explore', open: 'blink-blink' }), saving: { gameId: 'blink-blink', all: ['one', 'two'], party: false, progress: 0.62, state: 'busy' } },
  'library-saving-failed': { ...browsing({ tab: 'explore', open: 'blink-blink' }), saving: { gameId: 'blink-blink', all: ['one', 'two'], party: false, progress: 0, state: 'failed' } },
  'library-saving-full': { ...browsing({ tab: 'explore', open: 'blink-blink' }), saving: { gameId: 'blink-blink', all: ['one', 'two'], party: false, progress: 0, state: 'failed', full: true } },
  'library-saving-map-failed': { ...browsing({ tab: 'explore', open: 'apex-apricots' }), saving: { gameId: 'apex-apricots', mapId: 'cider-hill', party: false, progress: 0, state: 'failed', outdated: true } },
  'library-saving-outdated': { ...browsing({ tab: 'explore', open: 'blink-blink' }), saving: { gameId: 'blink-blink', all: ['one', 'two'], party: false, progress: 0, state: 'failed', outdated: true } },
  servers: publicly(),
  'servers-party': { ...publicly(), ...pick(inParty(room(4))) },
  'servers-none': publicly({ filters: { modeId: '', room: true, open: true, anyone: true }, list: listed.slice(2, 5) }),
  'servers-empty': publicly({ list: [] }),
  'servers-looking': publicly({ list: null, looking: true }),
  'servers-trouble': publicly({ problem: 'unreachable' }),
  'servers-incompatible': publicly({ list: null, problem: 'incompatible' }),
  'server-next': visiting('p4', { rotating: true }, { result: between, advanceAt: Date.now() + 8000 }, { due: 8000 }),
  // Somebody with a place can give it up to watch.
  'server-seated': visiting('p4', {}, {}, { catalog: { ...moded, games: moded.games.map(game => ({ ...game, spectators: true as const })) } }),
  'server-late': visiting('p4', { waiting: ['p4', 'p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'], phase: 'playing', match: matchOf(room(4)), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { catalog: shown }),
  'server-short': visiting('p1', { rotating: true }, { players: people(2), seats: ['p1'], ping: { p0: 4, p1: 31 }, result: between }, { catalog: { ...moded, games: moded.games.map(game => ({ ...game, maps: game.maps.map(map => ({ ...map, minPlayers: 2 })) })) } }),
  'server-own': visiting('p0', {}, { ping: { p0: 0, p1: 31, p2: 18, p3: 44, p4: 62, p5: 27 } }),
  'server-reserve': visiting('p5', { waiting: ['p4'] }, { seats: ['p0', 'p1', 'p2', 'p3'], phase: 'playing', match: matchOf(room(4)), scores, startedAt: 0 }, { catalog: shown }),
  'server-watcher-lost': visiting('p5', { watchOnly: ['p5'] }, { seats: ['p0', 'p1', 'p2', 'p3', 'p4'] }, { catalog: shown, link: 'reconnecting' }),
  // Somebody came only to watch and stopped. The owner cannot give them a place either.
  'server-watcher': visiting('p5', { watchOnly: ['p4', 'p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'], spectators: ['p4'] }, { catalog: { ...moded, games: moded.games.map(game => ({ ...game, spectators: true as const })) } }),
  // Nobody can take their advice before a place is free.
  'server-watcher-full': visiting('p5', { watchOnly: ['p5'], places: 5 }, { seats: ['p0', 'p1', 'p2', 'p3', 'p4'] }, { catalog: shown }),
  'server-playing': visiting('p0', { waiting: ['p4', 'p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'], phase: 'playing', match: matchOf(room(4)), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { catalog: shown }),
  'server-refused': visiting('p0', {}, { seats: ['p0', 'p1', 'p2', 'p3'], phase: 'playing', match: matchOf(room(4)), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { catalog: shown, problem: 'The server could not block this player.' }),
  // Somebody who can only watch, in a game without a view for that.
  'server-blind': visiting('p5', { watchOnly: ['p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'], phase: 'playing', match: matchOf(room(4)), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }),
  'settings-visiting': { ...alone, page: 'settings', ...pick(visiting('p4', { rotating: true })) },
  // The other pages, for somebody who visits a server alone.
  'servers-visiting': { ...publicly(), ...pick(visiting('p4', { rotating: true })) },
  'library-visiting': { ...browsing({ tab: 'explore', open: 'arena' }), ...pick(visiting('p0', { rotating: true }, { advanceAt: Date.now() + 8000 })), due: 8000 },
  'visit-asked': proposed('p4', 3, { p0: { choice: 'play', access: 'approved' } }),
  'visit-password': proposed('p0', listed.findIndex(({ password }) => password), answers),
  'visit-full': proposed('p0', 0, { p0: { choice: 'play', access: 'approved' }, p1: { choice: 'play', access: 'approved' } }),
  'visit-ready': proposed('p0', 3, { p0: answers.p0!, p1: answers.p1!, p2: answers.p0!, p3: answers.p0!, p4: { choice: 'watch', access: 'approved' } }),
  // The server did not let this player in.
  // Friends without a place wait for the leader as well.
  'visit-asked-out': { ...proposed('p4', 3, {}), room: { ...room(5, 'heliostat'), seats: ['p0', 'p1', 'p2'], sittingOut: ['p3', 'p4'], spectators: ['p3'], proposal: { id: 'plan', server: listed[3]!, expiresAt: 0, answers: {} } } },
  'visit-asked-watching': { ...proposed('p3', 3, {}), room: { ...room(5, 'heliostat'), seats: ['p0', 'p1', 'p2'], sittingOut: ['p3', 'p4'], spectators: ['p3'], proposal: { id: 'plan', server: listed[3]!, expiresAt: 0, answers: {} } } },
  // The leader has no place in the next round, so their bar holds the most buttons.
  'visit-crowded': { ...proposed('p0', 3, { p0: { choice: 'play', access: 'approved' } }), room: { ...room(9, 'sluice'), seats: people(9).slice(1).map(({ id }) => id), sittingOut: ['p0'], proposal: { id: 'plan', server: listed[3]!, expiresAt: 0, answers: { p0: { choice: 'play', access: 'approved' } } } } },
  'visit-failed': proposed('p2', 3, answers, { stranded: 'plan', problem: 'This server is full.' }),
  'visit-failed-leader': proposed('p0', 3, { ...answers, p0: { choice: 'play', access: 'needed' } }, { stranded: 'plan', problem: 'The connection to the server was lost.' }),
  'visit-failed-elsewhere': { ...browsing({ tab: 'explore' }), ...pick(proposed('p2', 3, answers)), stranded: 'plan' },
  'visit-pass': proposed('p1', 3, { p0: answers.p0!, p1: answers.p1!, p2: answers.p0!, p3: answers.p0!, p4: answers.p0! }),
  'visit-away': inParty({ ...room(5, 'heliostat'), visiting: { id: '', server: listed[3]!, members: ['p0', 'p1', 'p2', 'p3'] } }, { selfId: 'p4', catalog: moded }),
  'visit-away-out': inParty({ ...room(5, 'heliostat'), seats: ['p0', 'p1', 'p2', 'p3'], sittingOut: ['p4'], visiting: { id: '', server: listed[3]!, members: ['p0', 'p1', 'p2', 'p3'] } }, { selfId: 'p4', catalog: moded }),
  'visit-away-empty': inParty({ ...gathering(5), visiting: { id: '', server: listed[3]!, members: ['p0', 'p1', 'p2', 'p3'] } }, { selfId: 'p4', catalog: moded }),
  'visit-away-leader': inParty({ ...room(5, 'heliostat'), visiting: { id: '', server: listed[0]!, members: ['p1'] } }, { ...hosting, catalog: moded }),
  'visit-sign-in': proposed('p2', listed.findIndex(({ password }) => password), answers, { going: { server: listed.find(({ password }) => password)!, access: 'http://127.0.0.1:1/' } }),
  // Who came along to watch goes back with the others, or alone.
  'visit-watcher': visiting('p5', { watchOnly: ['p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'] }, { catalog: shown, home: { room: { ...room(5, 'heliostat'), visiting: { id: '', server: listed[0]!, members: ['p0', 'p1'] } }, selfId: 'p0', link: 'online' } }),
  'visit-watcher-alone': visiting('p5', { watchOnly: ['p5'] }, { seats: ['p0', 'p1', 'p2', 'p3'] }, { catalog: shown, home: { room: room(1, 'heliostat'), selfId: 'p0', link: 'online' } }),
  'visit-playing': visiting('p4', { rotating: true }, { result: between, advanceAt: Date.now() + 8000 }, { due: 8000, home: { room: { ...room(5, 'heliostat'), visiting: { id: '', server: listed[0]!, members: ['p0', 'p1', 'p3'] } }, selfId: 'p0', link: 'online' } }),
  'visit-playing-many': visiting('p4', { rotating: true }, { result: between, advanceAt: Date.now() + 8000 }, { due: 8000, home: { room: { ...crowd, visiting: { id: '', server: listed[0]!, members: ['p0', 'p1', 'p3'] } }, selfId: 'p0', link: 'online' } }),
  // On another page, while the operator asks this player something.
  'visit-sign-in-elsewhere': { ...browsing({ tab: 'explore' }), ...pick(proposed('p2', 3, answers)), going: { server: listed[3]!, access: 'http://127.0.0.1:1/' } },
  'servers-joining': publicly({}, { going: { server: listed[1]!, access: '' } }),
  'servers-password': publicly({}, { going: { server: listed.find(({ password }) => password)!, access: 'http://127.0.0.1:1/' } }),
  'servers-nameless': publicly({}, { profile: { ...alone.profile, name: '' } }),
  'visit-elsewhere': { ...browsing({ tab: 'explore' }), ...pick(proposed('p4', 3, {})) },
  'library-servers': { ...browsing({ tab: 'explore', open: 'arena' }), servers: publicly().servers },
  'library-guest': { ...browsing({ tab: 'explore', open: 'arena' }), ...pick(inParty(room(4))), selfId: 'p1' },
  'library-desktop': { ...browsing({ tab: 'explore', open: 'arena' }), desktop },
  start: { ...alone, page: 'party' },
  'party-shelf': inParty(four, { catalog: shelf }),
  'party-saving-long': inParty(four, {
    catalog: { ...shelf, games: shelf.games.map(g => g.id === 'circuit' ? { ...g, name: 'W'.repeat(80) } : g) },
    saving: { gameId: 'circuit', mapId: 'circuit-0', party: false, progress: 0.37, state: 'busy' }
  }),
  'games-sizes': inParty({ ...room(3, 'heliostat'), mapId: 'circuit-2' }, { catalog: sizes, page: 'games' }),
  newcomer: { ...alone, page: 'party', profile: { ...alone.profile, name: '' }, problem: 'No answer from 192.168.1.20:4200. Check that you are on the same network and that your friend is still sharing.' },
  invited: { ...alone, page: 'party', invited: 'QK7MX2RD', profile: { ...alone.profile, name: '' } },
  'guest-waiting': { ...alone, page: 'party', link: 'connecting', waiting: true, guest: { host: internet.operator, used: false } },
  'invited-waiting': { ...alone, page: 'party', link: 'connecting', invited: 'QK7MX2RD', waiting: true },
  'invited-unwatchable': { ...alone, page: 'party', link: 'connecting', invited: 'QK7MX2RD', waiting: 'unwatchable' },
  'games-waiting': { ...alone, page: 'party', link: 'connecting', waiting: true, pasted: 'http://192.168.1.20:4200/#join=QK7MX2RD', desktop },
  settings: { ...alone, page: 'settings', desktop, sharing: { on: false, addresses: [], port: null, error: null } },
  'settings-saving': { ...alone, page: 'settings', section: 'downloads', catalog: shelf, saving: { gameId: 'arena', party: false, progress: 0.42, state: 'busy' } },
  'settings-failed': { ...alone, cores: ['arena'], page: 'settings', section: 'downloads', catalog: shelf, saving: { gameId: 'circuit', party: false, progress: 0, state: 'failed' } },
  'settings-failed-map': { ...browsing(), page: 'settings', section: 'downloads', saving: { gameId: 'arena', mapId: 'sluice', party: false, progress: 0, state: 'failed' } },
  'settings-from-tab': tuning('arena', habits, { raw: { arena: true }, origin: { gameId: 'arena', page: 'games' } }),
  'settings-game': { ...alone, page: 'settings', section: 'games' },
  'settings-words': { ...alone, page: 'settings', section: 'games', catalog: wordy, places: { games: 'wordy' }, profile: { ...alone.profile, games: { wordy: { player: { title: 'b' }, local: { shake: 2500 } } } } },
  'settings-downloads': { ...browsing(), page: 'settings', section: 'downloads', kept: { ...held, ...away } },
  'settings-downloads-app': { ...alone, page: 'settings', section: 'downloads', desktop },
  'controls-words': { ...tuning('wordy', { wordy: { local: { jump: 'NumpadEnter', fire: 'NumpadEnter' } } }), catalog: wordy },
  'account-out': account({}),
  'account-out-offline': account({ trouble: 'offline' }),
  'account-out-address': account({ trouble: 'address' }),
  'account-ended': account({ news: 'ended' }),
  'account-left': account({ news: 'left' }),
  'account-code': account({ step: 'code' }),
  'account-out-trial': account({ codes: 'terminal' }),
  'account-out-trial-address': account({ codes: 'terminal', trouble: 'address' }),
  'account-code-trial': account({ step: 'code', codes: 'terminal' }),
  'account-code-waiting': account({ step: 'code', busy: true, renewable: true }),
  'account-code-renewed': account({ step: 'code', news: 'renewed' }),
  'account-code-wrong': account({ step: 'code', trouble: 'wrong', renewable: true }),
  'account-code-expired': account({ step: 'code', trouble: 'expired', renewable: true }),
  'account-code-busy': account({ step: 'code', trouble: 'busy', renewable: true }),
  'account-unconfirmed': account({ ...signedIn, step: 'unconfirmed', trouble: 'offline' }),
  'account-off': account(signedIn),
  'account-checking': account({ ...signedIn, sync: 'checking' }),
  'account-synced': account({ ...signedIn, sync: 'synced' }),
  'account-away': account({ ...signedIn, sync: 'away' }),
  'account-refused': account({ ...signedIn, sync: 'refused' }),
  'account-erased': account({ ...signedIn, news: 'erased' }),
  'account-erase-waiting': account({ ...signedIn, busy: true }),
  'account-unerased': account({ ...signedIn, unerased: true }),
  'account-unerased-ended': account({ news: 'ended', unerased: true }),
  'account-unerased-code': account({ step: 'code', unerased: true }),
  'account-unerased-unconfirmed': account({ ...signedIn, step: 'unconfirmed', trouble: 'offline', unerased: true }),
  'account-unreadable': account({ ...signedIn, sync: 'synced', unreadable: ['arena/player/color'] }),
  'account-differs-unreadable': account({ ...signedIn, sync: 'differs', differences: [themed], unreadable: ['arena/player/color'] }),
  'account-differs-one': account({ ...signedIn, sync: 'differs', differences: [themed] }),
  'account-differs': account({ ...signedIn, sync: 'differs', differences: [themed, { id: 'favorites', here: ['arena', 'circuit'], account: ['arena', 'command'] },
    { id: 'arena/player/color', here: 'sky', account: 'amber' }, { id: 'arena/local/crosshair', here: 'dot-cross', account: 'circle' }, { id: 'arena/local/motion', here: false, account: true }] }),
  'account-aside-away': account({ ...signedIn, sync: 'away', aside: 'away' }, { page: 'history', rounds }),
  'account-aside-differs': account({ ...signedIn, sync: 'differs', aside: 'differs' }, { page: 'history', rounds }),
  'account-aside-ended': account({ news: 'ended', aside: 'ended' }, { page: 'games', unsaved: true }),
  'account-aside-settings': account({ ...signedIn, sync: 'differs', aside: 'differs' }, { section: 'general' }),
  'documents-aside-window': account({ ...signedIn, sync: 'differs', aside: 'differs' }, documents('window', 'game/cairn')),
  'documents-aside-page': account({ ...signedIn, sync: 'differs', aside: 'differs' }, documents('page', 'game/cairn')),
  'controls-fresh': tuning(''),
  'controls-kind': tuning('@shooter', habits),
  'controls-game': tuning('arena', habits, { raw: { arena: true } }),
  'controls-defaults': tuning('foundry'),
  // Somebody who played Arena before its aim changed, with a zoom in percent.
  'controls-old': { ...tuning('arena', { arena: { aim: 'old', local: { zoomSensitivity: 150 } } }), catalog: { ...tuned, games: [{ ...shooter, localSettings: shooter.localSettings.map(field => field.id === 'zoom' ? { ...field, id: 'zoomSensitivity' } : field) }, foundry] } },
  'controls-racing': tuning('circuit', { '@racing': { local: { forward: 'ArrowUp' } } }),
  // The second game came later, and there a jump lasts.
  'controls-refused': tuning('@shooter', { '@shooter': { local: { jump: 'WheelUp' } } }, holdsJump),
  'controls-outdated': tuning(foundry.id, { [foundry.id]: { local: { jump: 'WheelUp' } } }, holdsJump),
  'controls-alone': tuning('command', { command: { local: { fire: 'KeyE', jump: 'KeyJ' } } }),
  'match-controls': inParty({ ...team, phase: 'playing', match: matchOf(team), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { catalog: tuned, raw: { arena: false }, profile: { ...alone.profile, games: habits } }),
  'party-empty': { ...browsing(), ...inParty(gathering(3), hosting), catalog: many, profile: { ...alone.profile, favorites: ['cairn', 'apex-apricots'] } },
  // More friends than any game here holds.
  'party-empty-many': inParty({ ...gathering(1), players: crowd.players, ping: crowd.ping }, hosting),
  // Every game is for two or for four.
  'party-empty-few': inParty(gathering(3), { ...hosting, catalog: { ...sizes, games: sizes.games.slice(1) } }),
  'party-empty-guest': inParty(gathering(3), { selfId: 'p1' }),
  // The longest list without a tab stop of its own, and one that scrolls.
  'party-nine': inParty(room(9), { selfId: 'p3' }),
  'party-dozen': inParty(room(12), { selfId: 'p3' }),
  'party-sitting': inParty(room(8, 'sluice', { seats: ['p0', 'p1', 'p3', 'p4', 'p5', 'p7'], sittingOut: ['p2'], disconnected: ['p6'] }), { ...hosting, catalog: sixPlaces }),
  // Eight friends on a map for six. One waits for a place and one sits out.
  'party-overflow': inParty(full, { selfId: 'p6', catalog: sixPlaces }),
  'party-wait': inParty(full, { selfId: 'p7', catalog: sixPlaces }),
  'party-vacancy': inParty(room(5, 'sluice', { seats: ['p0', 'p1', 'p2', 'p3'], sittingOut: ['p4'] }), { selfId: 'p4', catalog: shown }),
  'party-join': inParty({ ...room(5, 'sluice', { seats: ['p0', 'p1', 'p2', 'p3'], sittingOut: ['p4'] }), result: { match: matchOf(room(4)), scores, teamScores: { ebb: 61, flood: 100 }, winner: 'flood', stats } }, { selfId: 'p4', catalog: shown }),
  'party-watching': inParty(room(6, 'sluice', { seats: ['p0', 'p1', 'p3'], spectators: ['p2', 'p4'], sittingOut: ['p2', 'p4', 'p5'] }), { selfId: 'p2', catalog: shown }),
  'party-watch-next': inParty(room(6, 'sluice', { seats: ['p0', 'p1', 'p3'], spectators: ['p4'], sittingOut: ['p2', 'p4', 'p5'] }), { selfId: 'p2', catalog: shown }),
  'party-watch-countdown': inParty(room(5, 'sluice', { seats: ['p0', 'p1', 'p3', 'p4'], spectators: ['p2'], autoNext: true, advanceAt: 1, result: { match: matchOf(room(5, 'heliostat')), scores, teamScores: {}, winner: 'p1' } }), { selfId: 'p2', catalog: shown, due: Infinity }),
  'party-watch-running': inParty({ ...room(5, 'sluice', { seats: ['p0', 'p1', 'p3'], spectators: ['p4'], phase: 'playing', teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }), match: watched }, { selfId: 'p2', catalog: shown }),
  'party-loading-out': inParty({ ...room(5, 'sluice', { seats: ['p1', 'p2', 'p3'], sittingOut: ['p0', 'p4'], phase: 'loading' }), match: matchOf({ ...room(4), players: room(4).players.slice(1), hostId: 'p1' }) }, { catalog: shown }),
  'match-watching': inParty({ ...room(5, 'sluice', { seats: ['p0', 'p1', 'p3'], spectators: ['p2', 'p4'], phase: 'playing', teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }), match: watched }, { selfId: 'p4', catalog: shown, started: true, prepared: true }),
  'match-watching-late': inParty({ ...room(5, 'sluice', { seats: ['p0', 'p1', 'p3'], spectators: ['p4'], phase: 'playing', teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }), match: watched }, { selfId: 'p4', catalog: shown, progress: 0.38 }),
  // Many friends and a small map. Whoever does not play still fits.
  'party-crowd': inParty(crowd, hosting),
  'party-crowd-guest': inParty(crowd, { selfId: 'p20' }),
  'party-ready': inParty({ ...queued, readyUp: ['p1', 'p2', 'p4'], downloads: { p0: 'ready', p1: 'ready', p2: { percent: 47 }, p3: 'missing', p4: 'ready' } }, hosting),
  'party-ready-guest': inParty({ ...queued, readyUp: ['p1', 'p2'], downloads: { p0: 'ready', p1: { percent: 47 }, p2: 'ready' } }, { selfId: 'p1', saving: { gameId: 'arena', mapId: 'sluice', party: true, progress: 0.47, state: 'busy' } }),
  'party-queue': inParty(queued, hosting),
  'party-queue-long': inParty({ ...queued, autoNext: true, note: 'The countdown stopped because the party changed. The host can start when everyone is ready.', queue: Array.from({ length: 9 }, (_, index) => ({ ...queued.queue[index % 4]!, id: `q${index}` })) }, hosting),
  'party-queue-guest': inParty({ ...queued, autoNext: true }, { selfId: 'p1' }),
  'party-countdown': inParty({ ...queued, autoNext: true, advanceAt: 1, result: { match: matchOf(room(5, 'heliostat')), scores, teamScores: {}, winner: 'p1' } }, { ...hosting, due: Infinity }),
  'library-countdown': { ...browsing({ tab: 'explore' }), ...pick(inParty({ ...queued, autoNext: true, advanceAt: 1 })), due: Infinity },
  'library-countdown-stopped': { ...browsing({ tab: 'explore' }), ...pick(inParty({ ...queued, autoNext: true, note: 'The countdown stopped because the party changed. The host can start when everyone is ready.', result: { match: matchOf(room(5, 'heliostat')), scores, teamScores: {}, winner: 'p1' } })), counted: matchOf(room(5)).id },
  'party-empty-result': inParty({ ...gathering(4), result: { match: matchOf(room(4, 'heliostat')), scores, teamScores: {}, winner: 'p1' } }, hosting),
  'party-countdown-out': inParty({ ...queued, seats: queued.seats.filter(id => id !== 'p1'), sittingOut: ['p1'], players: queued.players.map(player => player.id === 'p1' ? { ...player, team: null } : player), autoNext: true, advanceAt: 1, result: { match: { ...matchOf(room(5, 'heliostat')), players: people(5, false).filter(({ id }) => id !== 'p1') }, scores: { p0: 14, p2: 7, p3: 11, p4: 0 }, teamScores: {}, winner: 'p0' } }, { selfId: 'p1', due: Infinity, problem: 'The selection changed. Check the lobby and try again.' }),
  'library-queue-full': { ...browsing({ tab: 'explore', open: 'arena' }), ...pick(inParty({ ...queued, queue: Array.from({ length: 32 }, (_, index) => ({ ...queued.queue[index % 4]!, id: `q${index}` })) })), selfId: 'p1' },
  'library-queue': { ...browsing({ tab: 'explore', open: 'arena' }), ...pick(inParty(queued)), selfId: 'p1' },
  'party-alone': inParty(room(1), { desktop, hosting: true, inviteUrl: '', sharing: { on: false, addresses: [], port: null, error: null } }),
  'party-teams': inParty(team, { desktop, hosting: true, sharing: { on: true, addresses: ['192.168.1.20'], port: 4200, error: null } }),
  'party-networks': inParty(team, { ...hosting, network: '10.20.30.0/24', inviteUrl: 'http://10.20.30.40:4200/#join=QK7MX2RD', sharing: { on: true, addresses: ['192.168.1.20', '10.20.30.40', '100.101.102.103'], port: 4200, error: null, networks: [
    { address: '192.168.1.20', name: 'Wi-Fi', kind: 'network', subnet: '192.168.1.0/24' }, { address: '10.20.30.40', name: 'Ethernet at the office behind the desk', kind: 'network', subnet: '10.20.30.0/24' }, { address: '100.101.102.103', name: 'Tailscale', kind: 'vpn', subnet: '100.101.102.103/32' }] } }),
  'guest-link': { ...alone, page: 'party', catalog: { ...catalog, revision: '', games: [] }, guest: { host: unbroken, used: false }, problem: 'The party did not answer. Try again in a moment.' },
  'guest-used': { ...alone, page: 'party', guest: { host: internet.operator, used: true }, problem: 'The host stopped Internet sharing.' },
  'guest-party': inParty(team, { selfId: 'p1', inviteUrl: '', guest: { host: internet.operator, used: true } }),
  'internet-off': inParty(team, { ...hosting, internet: { ...internet, operator: unbroken, error: 'unreachable' } }),
  'internet-on': inParty(team, { ...hosting, internet: { ...internet, state: 'on', links: [minutes(9)], until: minutes(110), guests: ['p1'] } }),
  'internet-ending': inParty(team, { ...hosting, internet: { ...internet, state: 'on', links: [minutes(4), minutes(9)], until: minutes(12), guests: ['p1', 'p2'] } }),
  'internet-ending-empty': inParty(gathering(3), { ...hosting, internet: { ...internet, state: 'on', links: [minutes(4)], until: minutes(12), guests: ['p1', 'p2'] } }),
  'party-uneven': inParty(odd, { desktop, hosting: true, sharing: { on: true, addresses: ['192.168.1.20'], port: 4200, error: null } }),
  'party-uneven-guest': inParty({ ...odd, seats: odd.seats.slice(0, 6), players: odd.players.slice(0, 6).map((player, n) => ({ ...player, team: n < 4 ? 'ebb' : 'flood' })) }, { selfId: 'p1' }),
  'party-uneven-problem': inParty(odd, { problem: 'That map is not available any more. Choose another one.' }),
  'party-full': inParty(room(8, 'sluice', { disconnected: ['p4'], note: 'Kit left. The round was interrupted.' })),
  'party-waiting': inParty(waiting, { selfId: 'p5' }),
  // Kit left halfway.
  'party-organizer': inParty({ ...organizer, seats: ['p1', 'p3', 'p4'], players: organizer.players.filter(({ id }) => id !== 'p2'), phase: 'playing', startedAt: Date.now(), scores, teamScores: { ebb: 34, flood: 52 },
    match: matchOf({ ...organizer, hostId: 'p1', players: organizer.players.slice(1) }), ready: organizer.seats }, hosting),
  'party-guest': inParty(team, { selfId: 'p1' }),
  'party-few-seats': inParty(room(2, 'heliostat', { mapId: 'cabin', gameSettings: { ...defaults(game.settings), bots: 8 } }), { catalog: { ...catalog, games: [{ ...game, maps: [...game.maps, { ...game.maps[1]!, id: 'cabin', name: 'Cabin', maxPlayers: 6 }] }] } }),
  'party-one-bot': inParty(room(5, 'heliostat', { hostId: 'p4' })),
  'party-no-bots': inParty(room(1, 'heliostat', { gameSettings: { ...defaults(game.settings), bots: 0 } }), hosting),
  'party-uneven-filled': inParty({ ...room(6), players: people(6).map((player, n) => ({ ...player, team: n ? 'ebb' : 'flood' })) }, hosting),
  'party-saving': inParty(team, { selfId: 'p1', saving: { gameId: 'arena', mapId: 'sluice', party: true, progress: 0.42, state: 'busy' } }),
  'party-saving-other': inParty(team, { catalog: shelf, saving: { gameId: 'circuit', party: false, progress: 0.42, state: 'busy' } }),
  'party-saving-game': inParty(team, { saving: { gameId: 'arena', party: true, progress: 0.42, state: 'busy' } }),
  'party-saving-failed': inParty(team, { saving: { gameId: 'arena', mapId: 'sluice', party: true, progress: 0, state: 'failed' } }),
  'party-problem': inParty(team, { problem: 'That map is not available any more. Choose another one.' }),
  'guest-lost': inParty(team, { selfId: 'p1', link: 'reconnecting' }),
  'games-lost': inParty(solo, { page: 'games', link: 'reconnecting' }),
  'party-solo': inParty(solo, browserHost),
  'party-unable': inParty({ ...solo, note: 'Morgan could not load the game.' }, { problem: loadAdvice('Arena', 'verification', false) }),
  'party-graphics': inParty({ ...solo, note: 'Morgan could not load the game.' }, { selfId: 'p1', paused: 'arena' }),
  'party-graphics-host': inParty({ ...room(7), gameSettings: { ...defaults(game.settings), bots: 0 } }, { paused: 'arena' }),
  'loading-paused': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1', 'p2', 'p3'] }, { paused: 'arena', held: true }),
  'party-lost': inParty(solo, { link: 'reconnecting' }),
  'results-teams': inParty({ ...team, result: { match: matchOf(team), scores, teamScores: { ebb: 61, flood: 100 }, winner: 'flood', stats } }),
  // The host already chose the next map. The columns belong to the one just played.
  'results-rotated': inParty({ ...solo, result: { match: matchOf(team), scores, teamScores: { ebb: 61, flood: 100 }, winner: 'flood', stats } }),
  'results-long-label': inParty(settled, { catalog: labelled('Settlements that still belong to this side at the end of the last winter season!') }),
  'results-long-word': inParty(settled, { catalog: labelled('Nederzettingen'.repeat(6).slice(0, 80)) }),
  'results-solo': inParty({ ...solo, result: { match: matchOf(solo), scores, teamScores: {}, winner: 'p1' } }, { selfId: 'p1' }),
  loading: inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1'], loading: { p2: { step: 'download', percent: 71 }, p3: { step: 'prepare', percent: 8 } } }, { progress: 0.42 }),
  'loading-preparing': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1'], loading: { p2: { step: 'prepare', percent: 100 } } }, { progress: 1, preparation: 0.42 }),
  'loading-unmeasured': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: [], loading: { p2: { step: 'download', percent: 100 } } }, { progress: 1 }),
  'loading-desktop': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1'], loading: { p2: { step: 'download', percent: 71 } } }, { ...hosting, progress: 0.42 }),
  'loading-last': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1', 'p2', 'p3'] }, { progress: 1, preparation: 1 }),
  waiting: inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p0', 'p1'] }, { progress: 1 }),
  'match-four': inParty({ ...four, phase: 'playing', match: matchOf(four), teamScores: { amber: 34, teal: 52, violet: 8, stone: 100 }, startedAt: 0 }, { catalog: shelf }),
  'match-hundred': inParty({ ...four, phase: 'playing', match: matchOf(four), teamScores: { amber: 134, teal: 152, violet: 108, stone: 100 }, startedAt: 0 }, { catalog: shelf }),
  // Somebody who watches and leads the party has the most in the bar.
  'match-watched': inParty({ ...four, phase: 'playing', match: matchOf({ ...four, players: four.players.slice(1) }), seats: four.players.slice(1).map(({ id }) => id), spectators: ['p0'], sittingOut: ['p0'], teamScores: { amber: 134, teal: 152, violet: 108, stone: 100 }, startedAt: 0 }, { catalog: shelf }),
  'match-many': inParty({ ...docks, phase: 'playing', match: matchOf(docks), teamScores: Object.fromEntries(wharves.map(({ id }, n) => [id, 100 + n])), startedAt: 0 }, { catalog: { ...shelf, games: shelf.games.map(game => ({ ...game, maps: game.maps.map(map => map.id === docks.mapId ? { ...map, teams: wharves } : map) })) } }),
  'match-two': inParty({ ...pair, phase: 'playing', match: matchOf(pair), scores: { p0: 114, p1: 109 }, startedAt: 0 }),
  'match-observed': inParty({ ...room(3, 'heliostat', { seats: ['p1', 'p2'], spectators: ['p0'] }), phase: 'playing', match: matchOf({ ...room(3, 'heliostat'), players: people(3, false).slice(1) }), scores: { p1: 114, p2: 109 }, startedAt: 0 }),
  'match-coached': inParty({ ...room(2, 'heliostat'), phase: 'playing', practice: true, match: matchOf({ ...room(2, 'heliostat'), players: people(2).slice(1) }), seats: ['p1'], spectators: ['p0'], sittingOut: ['p0'], scores: { p1: 114 }, startedAt: 0 }),
  'match-titled': inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], teamScores: { ebb: 134, flood: 152 }, scores, startedAt: 0 },
    { catalog: { ...catalog, games: catalog.games.map(game => ({ ...game, maps: game.maps.map(map => ({ ...map, name: 'The Northern Crossing at Dawn' })) })) } }),
  'match-short': inParty({ ...uneven, phase: 'playing', match: matchOf(uneven), scores: { p0: 114, p1: 109 }, startedAt: 0 }),
  'match-below': inParty({ ...room(1, 'heliostat', { phase: 'playing', scores: { p0: 1, 'bot-0': -8888 }, startedAt: 0, computerPlayers: bots.slice(0, 1) }), match: matchOf(room(1, 'heliostat')) }),
  'match-teams': inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], teamScores: { ebb: 134, flood: 152 }, scores, startedAt: 0 }),
  'match-lost': inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], disconnected: ['p1'], teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }),
  'match-names': inParty({ ...solo, phase: 'playing', match: matchOf({ ...solo, players: solo.players.map((player, n) =>
    ({ ...player, name: ['Wilhelmina Oosterhuis-V.', 'Maximiliaan van den Berg', 'Alexandrina Montgomery', 'Bartholomeus Janssen'][n]! })) }),
    scores, startedAt: 0, computerPlayers: [{ id: 'bot-1', name: 'Vesper', team: null }] }, { selfId: 'p2' }),
  'results-bot': inParty({ ...solo, result: { match: matchOf(solo), scores: { ...scores, 'bot-1': 25 }, teamScores: {}, winner: 'bot-1',
    stats: { ...stats, 'bot-1': { kills: 25, deaths: 4, accuracy: 41 } }, computerPlayers: [{ id: 'bot-1', name: 'Vesper', team: null }] } }),
  'match-interrupted': inParty({ ...team, phase: 'playing', match: matchOf(team), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { interrupted: 'startup' }),
  'match-graphics': inParty({ ...team, phase: 'playing', match: matchOf(team), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { interrupted: 'graphics', paused: 'arena' }),
  'match-practice': inParty({ ...room(1, 'heliostat', { phase: 'playing', scores: { p0: 14 }, startedAt: 0, practice: true }), match: matchOf(room(1, 'heliostat')) }),
  'results-practice': inParty({ ...room(1, 'heliostat'), result: { match: matchOf(room(1, 'heliostat')), scores: { p0: 14 }, teamScores: {}, winner: null, practice: true } }),
  match: inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }),
  'match-unsaved': inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { unsaved: true }),
  'match-internet': inParty({ ...team, phase: 'playing', match: matchOf(team), ready: [], teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 },
    { ...hosting, internet: { ...internet, state: 'on', links: [], until: minutes(12), guests: ['p1', 'p2'] } }),
  'guide-library': { ...alone, guide: { gameId: 'arena' } },
  'guide-party': inParty(team, { ...browserHost, guide: { gameId: 'arena', mapId: 'sluice' } }),
  'guide-blocked': inParty(team, { selfId: 'p1', guide: { gameId: 'arena', mapId: 'sluice', blocked: true } }),
  'guide-loading': inParty({ ...team, phase: 'loading', match: matchOf(team), ready: ['p1'] }, { progress: 0.42, guide: { gameId: 'arena', mapId: 'sluice' } }),
  'guide-match': inParty({ ...team, phase: 'playing', match: matchOf(team), teamScores: { ebb: 34, flood: 52 }, scores, startedAt: 0 }, { guide: { gameId: 'arena', mapId: 'sluice' } }),
  'guide-mode': inParty(versus, { ...hosting, catalog: moded, guide: { gameId: 'arena', mapId: 'sluice' } }),
  // The page of the other window. Nobody changed a key in the others.
  'guide-page': inParty(team, { guide: { gameId: 'arena', mapId: 'sluice' }, profile: { ...alone.profile, games: { arena: { local: { alternate: 'KeyF', jump: 'NumpadMultiply' } } } } }),
  'guide-page-game': { ...alone, guide: { gameId: 'arena' } },
  'guide-page-modes': { ...alone, catalog: moded, guide: { gameId: 'arena' } },
  'guide-page-name': inParty(team, { catalog: { ...catalog, games: [{ ...game, name: 'The slow and patient game of basins, gates, pumps and one remarkably large flood' }] }, guide: { gameId: 'arena', mapId: 'sluice' } }),
  // The party went on to a game without a guide while the window was open.
  'guide-page-none': { ...alone, catalog: { ...catalog, games: [{ ...game, guide: undefined, maps: game.maps.map(map => ({ ...map, guide: undefined })) }] }, guide: { gameId: 'arena', mapId: 'sluice' } },
  'match-solo': inParty({ ...solo, phase: 'playing', match: matchOf(solo), scores, startedAt: 0 }, { selfId: 'p2' })
}
