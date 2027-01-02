import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Room } from '../../shared/protocol'
import { accepts, type Game } from '../../sdk/index'
import { askable, company, fallback, findMap, loadAdvice, openingMap, partyFields, partySizes, pausedAdvice, seatCap, snap, stoppedAdvice, stagePercent, stageText, teamsAreDrawn, unevenTeams, unfit, wished, type GameMap } from '../../web/rules'
import { catalog, moded, states } from './fixtures'
import { standing } from '../../web/ui/members'
import { startText } from '../../web/ui/queue'

const game = catalog.games[0]!
const sluice = game.maps[0]!
const humans: GameMap = { ...sluice, teamBalance: { target: 'equal' } }
const four: GameMap = { ...sluice, teams: ['Amber', 'Teal', 'Violet', 'Stone'].map(name => ({ id: name.toLowerCase(), name, color: '#fff' })) }
const three: GameMap = { ...four, teams: four.teams.slice(0, 3) }

test('waiting members do not change the bot estimate or team balance', () => {
  const players = Array.from({ length: 9 }, (_, i) => ({
    id: 'p' + i, team: i < 8 ? sluice.teams[i % 2]!.id : null, name: 'Player', settings: {}
  }))
  const room = { players, seats: players.slice(0, 8).map(p => p.id), hostId: 'p0', gameSettings: { bots: 8 } } as unknown as Room
  for (const teamPolicy of [undefined, 'shuffle'] as const) {
    room.teamPolicy = teamPolicy
    assert.deepEqual(company(room, game, sluice), { bots: 0, alone: false, sides: [4, 4] })
    assert.equal(unevenTeams(room, game, humans, 'p0'), '')
  }
})

/** Sizes gives the players of each team. The first player is the host. */
function say(sizes: number[], { bots = 0 as number | boolean, map = sluice, of = game, self = 0, teamPolicy = undefined as Room['teamPolicy'] } = {}): string {
  const players = sizes.flatMap((size, index) => Array(size).fill(map.teams[index]?.id ?? null))
    .map((team, index) => ({ id: 'p' + index, name: 'Player', team, settings: {} }))
  return unevenTeams({ players, seats: players.map(p => p.id), hostId: 'p0', teamPolicy, gameSettings: { bots } } as unknown as Room, of, map, 'p' + self)
}

/** Bots that join, and whether the host stands alone. Without teams, sizes holds everyone. */
function join(sizes: number[], bots: number | boolean, map: GameMap = sluice, of = game) {
  const players = sizes.flatMap((size, index) => Array(size).fill(map.teams[index]?.id ?? null))
    .map((team, index) => ({ id: 'p' + index, name: 'Player', team, settings: {} }))
  const { bots: joining, alone } = company({ players, seats: players.map(p => p.id), hostId: 'p0', gameSettings: { bots } } as unknown as Room, of, map)
  return alone ? 'alone' : joining
}

const sized = (...spans: [number, number][]) => spans.map(([minPlayers, maxPlayers]) => ({ ...game.maps[1]!, id: `${minPlayers}-${maxPlayers}`, minPlayers, maxPlayers }))

test('a game names the party sizes it has a map for, and no others', () => {
  const say = (...spans: [number, number][]) => partySizes(sized(...spans))
  assert.equal(say([2, 2], [4, 4]), '2 or 4 players')
  assert.equal(say([4, 4], [2, 2], [3, 3]), '2 to 4 players')
  assert.equal(say([1, 8], [2, 4]), '1 to 8 players')
  assert.equal(say([1, 1]), '1 player')
  assert.equal(say([1, 1], [1, 1], [3, 3]), '1 or 3 players')
  assert.equal(say([1, 2], [4, 4], [6, 8]), '1 to 2, 4 or 6 to 8 players')
})

test('a party that no game is for hears whether friends sit out or more should come', () => {
  const games = (...sizes: [number, number][]): Game[] => [{ ...game, maps: sizes.map(([minPlayers, maxPlayers]) => ({ ...sluice, minPlayers, maxPlayers })) }]
  assert.equal(unfit(games([2, 2], [4, 4]), 9), 'No game here holds all 9 of you. Pick any, and some friends sit out.')
  assert.equal(unfit(games([2, 2], [4, 4]), 3), 'No game here is for exactly 3. Invite one more friend.')
  assert.equal(unfit(games([3, 8]), 1), 'No game here is for one player. Invite 2 more friends.')
})

test('a party goes to the first map that everyone can play now', () => {
  const open = (party: number, current?: string, maps = sized([2, 2], [4, 4], [3, 3], [2, 8])) => openingMap({ ...game, maps }, party, current)?.id
  assert.deepEqual([1, 2, 3, 4, 5].map(party => open(party)), ['2-2', '2-2', '3-3', '4-4', '2-8'])
  assert.equal(open(3, undefined, sized([2, 2], [6, 8], [4, 4])), '6-8', 'then the first with room for more friends')
  assert.equal(open(5, undefined, sized([2, 2], [4, 4])), '2-2', 'nothing holds them, and the page says so')
  assert.equal(open(3, '4-4'), '4-4', 'a map chosen for four stays while they wait for the last one')
  assert.equal(open(3, '2-8'), '2-8')
  assert.equal(open(3, '2-2'), '3-3', 'a map they outgrew does not')
  assert.equal(open(3, undefined, []), undefined)
})

test('bots join up to the number a game asks for, people included', () => {
  const free = game.maps[1]!
  assert.equal(join([1], 6, free), 5)
  assert.equal(join([5], 6, free), 1)
  assert.equal(join([6], 6, free), 0)
  assert.equal(join([8], 6, free), 0)
  assert.equal(join([1], 12, { ...free, maxPlayers: 4 }), 3, 'never more than the map holds')
  assert.equal(join([1], 0, free), 'alone')
  assert.equal(join([1], 1, free), 'alone', 'the number counts the host')
  assert.equal(join([2], 0, free), 0)
  const { fill, ...silent } = free
  assert.equal(join([1], 6, silent), 0, 'a map that says nothing about bots promises nothing')
  assert.equal(join([1], 6, humans), 0)
})

test('the setting for bots never shows more players than the map holds', () => {
  const free = game.maps[1]!, six = { ...free, maxPlayers: 6 }
  const steps = (min: number, max: number, step: number): Game =>
    ({ ...game, settings: [{ id: 'bots', label: 'Bots', kind: 'number', default: min, min, max, step }] })
  const show = (of: Game, map: GameMap) => { const cap = seatCap(of, map); return cap && [cap.field.max, cap.seats] }
  assert.deepEqual(show(steps(0, 8, 1), six), [6, 6])
  assert.deepEqual(show(steps(0, 8, 2), six), [6, 6])
  assert.deepEqual(show(steps(0, 8, 1), { ...sluice, maxPlayers: 6 }), [6, 6], 'also when it evens out teams')
  assert.equal(show(steps(0, 8, 1), free), undefined, 'a map with room for all of them')
  assert.equal(show(steps(0, 4, 1), six), undefined)
  // Six is no choice here, so the control keeps the choices it has.
  assert.deepEqual(show(steps(0, 8, 4), six), [8, 6])
  assert.deepEqual(show(steps(7, 8, 1), six), [8, 6])
  // Only what a map names counts, and only a number.
  const { fill, ...silent } = six
  assert.equal(show(steps(0, 8, 1), silent), undefined)
  assert.equal(show(steps(0, 8, 1), { ...humans, maxPlayers: 6 }), undefined)
  assert.equal(show({ ...game, settings: [{ id: 'bots', label: 'Bots', kind: 'toggle', default: false }] }, six), undefined)
})

test('bots also even out teams, above the number when needed', () => {
  assert.equal(join([1, 0], 6), 5)
  assert.equal(join([1, 0], 1), 1)
  assert.equal(join([1, 0], 0), 'alone')
  assert.equal(join([3, 1], 6), 2)
  assert.equal(join([4, 1], 6), 3)
  assert.equal(join([5, 1], 6), 2, 'the map is full')
  assert.equal(join([3, 1], 0), 0)
  const toggle = { ...game, settings: [{ id: 'bots', label: 'Fill teams', kind: 'toggle' as const, default: false }] }
  assert.equal(join([2, 1], true, sluice, toggle), 1)
  assert.equal(join([2, 1], false, sluice, toggle), 0)
  assert.equal(join([1, 0], false, sluice, toggle), 'alone')
})

test('a game that did not load comes with advice that fits the reason and the device', () => {
  const say = (reason: Parameters<typeof loadAdvice>[1], desktop = false) => loadAdvice('Arena', reason, desktop)
  assert.equal(say('download'), 'Arena did not finish downloading. Check your connection and try again.')
  assert.equal(say('download', true), 'Arena did not finish downloading. Restart GameLobby and try again.')
  assert.equal(say('verification'), 'GameLobby could not verify the files for Arena. Try again. If it keeps happening, ask the host to check the build.')
  assert.equal(say('verification', true), 'GameLobby could not verify the files for Arena. Try again. If it keeps happening, install or build GameLobby again.')
  assert.equal(say('timeout'), 'Arena took too long to load. Try again.')
  assert.equal(say('startup'), 'Arena could not start on this device. Try again, or use another browser.')
  assert.equal(say('startup', true), 'Arena could not start on this device. Try again.')
  for (const reason of ['download', 'verification', 'timeout', 'startup'] as const) assert.doesNotMatch(say(reason), /3D|graphics|driver/)
})

test('the countdown tells a spectator they will keep watching, even when they are the host', () => {
  const { room, selfId } = states['party-countdown-out']!
  assert.ok(room)
  const watching = { ...room, sittingOut: [], spectators: [selfId] }
  assert.equal(startText(room, selfId), 'The next round starts automatically, without you.')
  assert.equal(startText(watching, selfId), 'The next round starts automatically. You will watch.')
  assert.equal(startText({ ...watching, hostId: selfId }, selfId), 'The next round starts automatically. You will watch. Stop turns this off.')
})

test('a graphics problem is only what the game reports, and promises no cure', () => {
  assert.equal(stoppedAdvice('Arena', 'startup'), 'The game stopped on this device. You can stay for the result or leave.')
  assert.equal(stoppedAdvice('Arena', 'graphics'), 'Arena reports a graphics problem on this device. Wait for the result or leave.')
  assert.equal(stoppedAdvice('Arena', 'graphics', true), 'Arena reports a graphics problem on this device. Wait for the result or stop watching.')
  assert.equal(stoppedAdvice('Arena', 'startup', true), 'The game stopped on this device. You can stay for the result or stop watching.')
  assert.equal(pausedAdvice('Arena', false), 'Games are paused in this tab because Arena reported a graphics problem.')
  assert.equal(pausedAdvice('Arena', true), 'Games are paused in this window because Arena reported a graphics problem.')
  for (const words of [stoppedAdvice('Arena', 'graphics'), pausedAdvice('Arena', true)]) assert.doesNotMatch(words, /restart|try again|driver|safe/i)
})

test('each stage of loading has its own words, and a finished step gives way to the next', () => {
  const say = (step: 'download' | 'prepare', percent?: number) => `${stageText({ step, percent }, true)} ${stagePercent({ step, percent })}`.trim()
  assert.equal(say('download', 0), 'Downloading 0%')
  assert.equal(say('download', 99), 'Downloading 99%')
  assert.equal(say('download', 100), 'Preparing')
  assert.equal(stageText({ step: 'download', percent: 40 }), 'Loading', 'the desktop app has the files, and a friend may use it')
  assert.equal(stageText({ step: 'download', percent: 100 }), 'Preparing')
  assert.equal(say('prepare'), 'Preparing')
  assert.equal(say('prepare', 0), 'Preparing 0%')
  assert.equal(say('prepare', 100), 'Almost ready')
})

test('only a map that asks for equal teams warns', () => {
  const { teamBalance, ...open } = sluice
  assert.equal(say([3, 1], { map: open }), '', 'one strong player against three can be the idea')
  assert.equal(say([5], { map: { ...sluice, teams: [] } }), '')
  assert.equal(say([4, 4]), '')
  assert.equal(say([2, 2, 2, 2], { map: four }), '')
  assert.equal(say([1, 0]), '', 'a single player practises')
})

test('a game that fills the teams evens them out as far as the map has room', () => {
  assert.equal(say([4, 3], { bots: 6 }), '')
  assert.equal(say([4, 0], { bots: 1 }), '')
  assert.equal(say([1, 0], { bots: 6 }), '')
  assert.equal(say([5, 1], { bots: 6 }), 'Uneven teams after filling: Ebb 5, Flood 3. You can join Flood.')
  assert.equal(say([5, 3], { bots: 8, self: 6 }), 'Uneven teams after filling: Ebb 5, Flood 3. Someone in Ebb can join Flood.')
  assert.equal(say([2, 1, 1], { bots: 6, map: three }), '')
})

test('a minimum that no equal teams can reach is too high', () => {
  assert.equal(say([1, 1, 1], { bots: 8, map: three }), 'Uneven teams after filling: Amber 3, Teal 3, Violet 2. Set "Fill with bots up to" to 6 to even them out.')
  assert.equal(say([1, 0, 0], { bots: 7, map: three }), 'Uneven teams after filling: Amber 3, Teal 3, Violet 2. Set "Fill with bots up to" to 6 to even them out.')
  assert.equal(say([1, 1, 1], { bots: 8, map: three, self: 1 }), 'Uneven teams after filling: Amber 3, Teal 3, Violet 2.')
  assert.equal(say([3, 3, 2], { bots: 6, map: three }), 'Uneven teams after filling: Amber 3, Teal 3, Violet 2.', 'eight people do not fit in three equal teams')
})

test('only a number the setting can take is suggested', () => {
  const steps = (min: number, max: number, step: number): Game =>
    ({ ...game, settings: [{ id: 'bots', label: 'Bots', kind: 'number', default: min, min, max, step }] })
  const filled = 'Uneven teams after filling: Amber 3, Teal 3, Violet 2.'
  assert.equal(say([1, 1, 1], { bots: 8, map: three, of: steps(0, 8, 4) }), filled + ' Set "Bots" to 4 to even them out.')
  assert.equal(say([1, 1, 1], { bots: 7, map: three, of: steps(1, 7, 3) }), filled + ' Set "Bots" to 4 to even them out.')
  assert.equal(say([1, 1, 1], { bots: 8, map: three, of: steps(0, 8, 8) }), filled + ' Set "Bots" to 0 to even them out.')
  assert.equal(say([2, 1, 1], { bots: 8, map: three, of: steps(0, 8, 8) }), filled, 'at 0 the teams would be uneven too')
  assert.equal(say([1, 1, 1], { bots: 7, map: three, of: steps(7, 8, 1) }), filled, 'every number is too high')
  assert.equal(say([2, 1, 1], { map: three, of: steps(0, 8, 4) }), 'Uneven teams: Amber 2, Teal 1, Violet 1. Set "Bots" to 4 to even them out.')
  assert.equal(say([2, 1, 1], { map: three, of: steps(0, 8, 8) }), 'Uneven teams: Amber 2, Teal 1, Violet 1.')
  assert.equal(say([2, 1], { map: { ...sluice, maxPlayers: 4 }, of: steps(0, 8, 8) }), 'Uneven teams: Ebb 2, Flood 1. Set "Bots" above 0 to even them out.', 'the map caps the number')
  assert.equal(say([2, 1], { of: steps(0, 6, 2) }), 'Uneven teams: Ebb 2, Flood 1. Set "Bots" above 0 to even them out.')
})

test('a move is suggested only where it leads somewhere', () => {
  const steps = (step: number): Game => ({ ...game, settings: [{ id: 'bots', label: 'Bots', kind: 'number', default: 0, min: 0, max: 8, step }] })
  const filled = 'Uneven teams after filling: Amber 3, Teal 3, Violet 2.'
  assert.equal(say([3, 1, 1], { bots: 8, map: three, of: steps(8) }), filled, 'the filled teams would stay the same')
  assert.equal(say([3, 1, 1], { bots: 8, map: three, of: steps(1) }), filled + ' You can join Teal.')
  assert.equal(say([2, 2, 1], { bots: 8, map: three, of: steps(1) }), filled + ' Set "Bots" to 6 to even them out.')
  assert.equal(say([3, 1, 1], { map: three, of: steps(8) }), 'Uneven teams: Amber 3, Teal 1, Violet 1. You can join Teal.')
})

test('many teams stay one short line', () => {
  const many: GameMap = { ...sluice, maxPlayers: 32, teams: Array.from({ length: 16 }, (_, n) => ({ id: 't' + n, name: 'Team ' + n, color: '#fff' })) }
  assert.equal(say([2, 3, ...Array(14).fill(1)], { map: many }), 'Uneven teams: Team 1 3, Team 2 1. Someone in Team 1 can join Team 2.')
})

test('an odd party can turn the filling on, which only the host can do', () => {
  assert.equal(say([4, 3]), 'Uneven teams: Ebb 4, Flood 3. Set "Fill with bots up to" above 0 to even them out.')
  assert.equal(say([3, 4]), 'Uneven teams: Ebb 3, Flood 4. Set "Fill with bots up to" above 0 to even them out.')
  assert.equal(say([4, 3], { self: 1 }), 'Uneven teams: Ebb 4, Flood 3.')
  assert.equal(say([3, 3, 2], { map: three }), 'Uneven teams: Amber 3, Teal 3, Violet 2.', 'nine places are needed and there are eight')
  const toggle: Game = { ...game, settings: [{ id: 'bots', label: 'Bots', kind: 'toggle', default: false }] }
  assert.equal(say([2, 1], { of: toggle, bots: false }), 'Uneven teams: Ebb 2, Flood 1. Turn on "Bots" to even them out.')
  assert.equal(say([2, 1], { of: toggle, bots: true }), '')
  assert.equal(say([5, 2], { of: toggle, bots: true }), 'Uneven teams after filling: Ebb 5, Flood 3. You can join Flood.')
})

test('players who chose their own teams can move first', () => {
  assert.equal(say([4, 2]), 'Uneven teams: Ebb 4, Flood 2. You can join Flood.')
  assert.equal(say([4, 2], { self: 5 }), 'Uneven teams: Ebb 4, Flood 2. Someone in Ebb can join Flood.')
  assert.equal(say([0, 2]), 'Uneven teams: Ebb 0, Flood 2. You can join Ebb.')
  assert.equal(say([5, 2]), 'Uneven teams: Ebb 5, Flood 2. You can join Flood.')
  assert.equal(say([3, 1, 2, 2], { map: four }), 'Uneven teams: Amber 3, Teal 1, Violet 2, Stone 2. You can join Teal.')
})

test('without a rule that fills the teams, only people count', () => {
  assert.equal(say([4, 3], { map: humans, bots: 6 }), 'Uneven teams: Ebb 4, Flood 3.')
  assert.equal(say([3, 1], { map: humans, bots: 6 }), 'Uneven teams: Ebb 3, Flood 1. You can join Flood.')
})

test('a map takes the rules of its mode, and its own without one', () => {
  const at = (mapId: string, modeId?: string) => findMap(moded, { gameId: 'arena', mapId, modeId })
  assert.deepEqual(at('sluice')!.settings.map(({ id }) => id), ['minutes', 'tide'])
  const alone = at('sluice', 'deathmatch')!
  assert.deepEqual([alone.name, alone.format, alone.teams, alone.stats, alone.teamScoreLabel], ['Sluice', 'No teams', [], undefined, undefined])
  assert.equal(at('heliostat', 'team-deathmatch'), undefined, 'a mode this map does not have')
})

test('a party keeps its wish where a map can meet it, and hears when it cannot', () => {
  assert.deepEqual(askable(catalog), [])
  assert.deepEqual(askable(moded).map(({ id }) => id), ['deathmatch', 'team-deathmatch'], 'each mode once')
  const [lock, tower] = moded.games[0]!.maps
  const plays = (map: GameMap, wish?: string) => wished(map, wish).mode
  assert.deepEqual([plays(lock!), plays(lock!, 'team-deathmatch'), plays(tower!, 'team-deathmatch'), plays(sluice)], ['Flood control', 'Team deathmatch', 'Hold the light', undefined])
  assert.equal(fallback(moded, lock!, 'team-deathmatch'), '')
  assert.equal(fallback(moded, tower!), '')
  assert.equal(fallback(moded, tower!, 'team-deathmatch'), 'No Team deathmatch on Heliostat. It plays Hold the light.')
  assert.equal(fallback({ ...moded, games: [...moded.games, game] }, sluice, 'deathmatch'), 'No Free-for-all deathmatch on Sluice. It plays its default.')
})

test('a default with the name of the wish is not called missing', () => {
  const same = { ...sluice, name: 'Quay', modeName: 'team deathmatch' }, from = { ...moded, games: [...moded.games, { ...game, id: 'other', maps: [same] }] }
  assert.equal(fallback(from, same, 'team-deathmatch'), '')
  const [mode] = partyFields(from, same)
  assert.equal(mode!.description, 'The default on Quay is team deathmatch.')
  assert.equal(fallback(from, same, 'deathmatch'), 'No Free-for-all deathmatch on Quay. It plays team deathmatch.')
})

test('friends who all play on one side have nothing to shuffle', () => {
  const together: GameMap = { ...sluice, teams: sluice.teams.slice(0, 1) }, only = { ...catalog, games: [{ ...game, maps: [together] }] }
  const drawn = (map: GameMap) => teamsAreDrawn({ teamPolicy: 'shuffle' } as Room, map)
  assert.deepEqual([drawn(together), drawn(sluice), drawn(game.maps[1]!)], [false, true, false])
  assert.deepEqual(partyFields(only, together), [], 'a library without opponents needs no such choice')
  assert.equal(partyFields(catalog, together)[0]!.description, 'Applies when teams play each other.')
  assert.equal(say([3], { map: together, teamPolicy: 'shuffle' }), '')
})

test('a party only sees the choices that some map has a use for', () => {
  const show = (from: typeof catalog, map: GameMap) => partyFields(from, map).map(({ id, description }) => [id, description])
  assert.deepEqual(show(catalog, sluice), [['teams', undefined]])
  assert.deepEqual(show({ ...catalog, games: [{ ...game, maps: [game.maps[1]!] }] }, game.maps[1]!), [])
  assert.deepEqual(show(moded, moded.games[0]!.maps[1]!), [['mode', 'The default on Heliostat is Hold the light.'], ['teams', 'Applies when teams play each other.']])
})

test('teams that are drawn at launch count as even as they can be, and name no side', () => {
  assert.equal(say([4, 0], { map: humans, teamPolicy: 'shuffle' }), '')
  assert.equal(say([5, 0], { map: humans, teamPolicy: 'shuffle' }), 'Uneven teams: 2 to 3 players each.')
  assert.equal(say([5, 0], { map: humans, teamPolicy: 'keep' }), 'Uneven teams: Ebb 5, Flood 0. You can join Flood.')
})

test('a number moves on the steps of its setting, however small they are', () => {
  type Range = [min: number, max: number, step: number]
  const field = ([min, max, step]: Range) => ({ id: 'fine', kind: 'number', label: 'Fine', min, max, step, default: min }) as const
  const fine: Range = [0, 0.000001, 1e-7], raised: Range = [1e-7, 0.000001, 1e-7]
  for (const [range, wanted, next] of [
    // An arrow, a value in between, and one beyond either end.
    [fine, 1e-7 + 1e-7, 2e-7], [fine, 2.6e-7, 3e-7], [fine, 9, 0.000001], [fine, -9, 0], [fine, 9e-7 + 1e-7, 0.000001],
    [raised, 0, 1e-7], [raised, 1e-7 + 1e-7, 2e-7], [raised, 9, 0.000001],
    [[0, 1, 0.1], 0.1 + 0.2, 0.3], [[0, 1, 0.1], 0.26, 0.3], [[-3.2e-6, 0, 1.6e-6], -1.7e-6, -1.6e-6], [[352.5, 353, 0.25], 352.6, 352.5],
    [[1, 9, 2], 4.2, 5], [[0, 0.19999999999999998, 0.1], 0.19, 0.19999999999999998], [[0, 1e-150, 1e-151], 2.2e-151, 2e-151]
  ] as const) {
    assert.ok(accepts(field(range as Range), range[1]), `${range} is a range a game can have`)
    assert.equal(snap(field(range as Range), wanted), next, `${wanted} in ${range}`)
    assert.ok(accepts(field(range as Range), next))
  }
  for (const [min, step] of [[0, 1e-8], [1e-7, 1.5e-7], [0.1, 0.001], [-3.2e-6, 1e-7], [50_000, 0.001], [7, 3]] as const) {
    const range = field([min, Number((min + 100 * step).toFixed(10)), step])
    for (let n = 0; n <= 100; n++) {
      const value = Number((min + n * step).toFixed(10))
      assert.ok(accepts(range, value))
      assert.equal(snap(range, value), value, `${value} from ${min} by ${step}`)
    }
  }
})

test('each member shows the one thing that counts now', () => {
  const room = { phase: 'loading', gameId: 'arena', mapId: 'sluice', disconnected: ['d'], seats: ['a', 'b', 'd'], ready: ['a'], readyUp: [], spectators: [], sittingOut: [], downloads: {} } as unknown as Room
  const say = (phase: Room['phase']) => ['a', 'b', 'c', 'd'].map(id => standing({ ...room, phase }, id).text)
  assert.deepEqual(say('loading'), ['Ready', 'Loading', 'No place yet', 'Reconnecting'])
  assert.deepEqual(say('playing'), ['Playing', 'Playing', 'No place yet', 'Reconnecting'])
  assert.deepEqual(say('lobby'), ['', '', 'No place yet', 'Reconnecting'])
  for (const phase of ['lobby', 'playing'] as const) assert.equal(standing({ ...room, phase, sittingOut: ['c'] }, 'c').text, 'Sitting out')
  assert.equal(standing({ ...room, phase: 'playing', spectators: ['c'] }, 'c').text, 'Watching')
  for (const [watchOnly, text] of [[[], 'Not playing'], [['c'], 'Here to watch']] as const) {
    assert.equal(standing({ ...room, sittingOut: ['c'], publicServer: { id: '', places: 2, waiting: [], watchOnly: [...watchOnly], rotating: false } }, 'c').text, text, 'a server has no friends who sit out')
  }
  const waiting: Room = { ...room, phase: 'lobby', readyUp: ['a'], downloads: { a: { percent: 47 }, b: 'missing', c: 'missing' } }
  assert.deepEqual(['a', 'b', 'c'].map(id => standing(waiting, id)), [
    { tone: 'ready', text: 'Ready, downloading 47%' }, { tone: 'here', text: 'Not downloaded' }, { tone: 'out', text: 'No place yet' }])
  assert.equal(standing({ ...waiting, downloads: { a: 'ready' } }, 'a').text, 'Ready')
})
