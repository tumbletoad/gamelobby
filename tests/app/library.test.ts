import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Game } from '../../sdk/index'
import { arrange, downloadRange, facets, firstView, laidOut, lately, mapLength, matches, noFilters, options, roundLength, shelved, silentGames, sizeText, successors, toggled, within, type Shelf } from '../../web/library'
import { loadProfile } from '../../web/profile'
import { browser } from '../../web/store'
import { docOf, startIn } from '../../web/ui/game'
import { states } from './fixtures'
import { invented } from './shelf'

const shelf: Shelf = { favorites: [], kept: {}, played: {} }
const names = (games: Game[]) => games.map(({ name }) => name)
const find = (filters: Partial<typeof noFilters>) => invented.filter(game => matches(game, { ...noFilters, ...filters }))
const byName = (name: string) => invented.find(game => game.name === name)!

test('the sizes of a game run from one map to all of them', () => {
  const game = { ...byName('Cairn'), coreBytes: 10_000_000 }
  const [map] = game.maps
  const sized = (...bytes: number[]) => ({ ...game, maps: bytes.map(bytes => ({ ...map!, bytes })) })
  assert.deepEqual(downloadRange(sized(5_000_000, 2_000_000, 3_000_000)), [12_000_000, 20_000_000])
  assert.equal(sizeText(sized(5_000_000, 2_000_000, 3_000_000)), '12 to 20 MB')
  assert.equal(sizeText(sized(5_000_000)), '15 MB', 'one map is one size')
  assert.equal(sizeText({ ...sized(5_000_000, 2_000_000, 3_000_000), sharedBytes: 1_000_000 }), '12 to 19 MB', 'what two maps share comes once')
})

test('a round is as long as the game says, or as its maps say together', () => {
  const { minutes: _, ...game } = byName('Cairn')
  const maps = ([[5, 8], undefined, [3, 6]] as const).map(minutes => ({ ...game.maps[0]!, minutes: minutes && [...minutes] as [number, number] }))
  assert.deepEqual(roundLength({ ...game, maps: [maps[0]!, maps[2]!] }), [3, 8])
  assert.deepEqual(roundLength({ ...game, minutes: [10, 20], maps }), [3, 20])
  assert.deepEqual(roundLength({ ...game, minutes: [20, 30], maps: [maps[0]!] }), [5, 8], 'a game whose maps all say their own')
  assert.equal(roundLength({ ...game, maps }), undefined, 'one map that says nothing leaves the whole open')
  const { settings, teams, format } = maps[0]!
  const long = { id: 'long', name: 'Long', description: 'Longer.', format, teams, settings, minutes: [20, 30] as [number, number] }
  assert.deepEqual(roundLength({ ...game, maps: [{ ...maps[0]!, modeName: 'Short', modes: [long] }] }), [5, 30], 'another mode counts too')
  const silent = { ...game, maps: [maps[1]!] }
  assert.equal(roundLength(silent), undefined)
  assert.equal(matches(silent, { ...noFilters, minutes: 45 }), false, 'a game that does not say is not promised to be short')
})

test('a search finds names, maps and tags, whatever the capitals and accents', () => {
  assert.ok(names(find({ text: 'cairn' })).includes('Cairn'))
  assert.ok(names(find({ text: '  CÁIRN ' })).includes('Cairn'))
  assert.ok(names(find({ text: 'summit' })).includes('Cairn'), 'by a map')
  assert.ok(names(find({ text: 'relaxed cairn' })).includes('Cairn'), 'words in any order')
  assert.equal(find({ text: 'cairn zebra' }).length, 0)
  assert.equal(find({ text: '   ' }).length, invented.length)
})

test('a group fits when one map holds exactly that many', () => {
  const [map] = byName('Cairn').maps
  const game = { ...byName('Cairn'), maps: [{ ...map!, minPlayers: 2, maxPlayers: 2 }, { ...map!, id: 'big', minPlayers: 4, maxPlayers: 8 }] }
  assert.deepEqual([1, 2, 3, 4, 8, 9].map(seats => matches(game, { ...noFilters, seats })), [false, true, false, true, true, false])
})

test('a group and a size ask for one map that answers both', () => {
  const [map] = byName('Cairn').maps
  const game = { ...byName('Cairn'), coreBytes: 10_000_000, maps: [{ ...map!, minPlayers: 2, maxPlayers: 5, bytes: 5_000_000 }, { ...map!, id: 'big', minPlayers: 4, maxPlayers: 8, bytes: 30_000_000 }] }
  const fits = (seats: number, size: number) => matches(game, { ...noFilters, seats, size })
  assert.deepEqual([fits(4, 25), fits(6, 25), fits(6, 40), fits(0, 25)], [true, false, true, true])
})

test('one of several genres is enough, and every chosen way to play must be there', () => {
  const some = find({ picked: { genre: ['Racing', 'Puzzle'] } })
  assert.ok(some.length && some.every(({ genre }) => genre === 'Racing' || genre === 'Puzzle'))
  assert.equal(some.length, find({ picked: { genre: ['Racing'] } }).length + find({ picked: { genre: ['Puzzle'] } }).length)
  const feature = facets.find(({ id }) => id === 'feature')!
  const both = find({ picked: { feature: ['Co-op', 'Playable alone'] } })
  assert.ok(both.length && both.every(game => ['Co-op', 'Playable alone'].every(value => feature.of(game).includes(value))))
})

test('free for all asks for one map where several players are on their own', () => {
  const [map] = byName('Cairn').maps
  const alone = { ...map!, teams: [], modes: [], maxPlayers: 1 }, together = { ...map!, id: 'big', teams: [{ id: 'all', name: 'All', color: '#888888' }], modes: [], maxPlayers: 8 }
  const free = (...maps: Game['maps']) => facets.find(({ id }) => id === 'feature')!.of({ ...byName('Cairn'), maps }).includes('Free for all')
  assert.equal(free(alone, together), false)
  assert.equal(free(alone, { ...together, teams: [] }), true)
})

test('a group and a way to play ask for one map that answers both', () => {
  const [map] = byName('Cairn').maps
  const game = { ...byName('Cairn'), maps: [{ ...map!, teams: [], modes: [], minPlayers: 2, maxPlayers: 2 },
    { ...map!, id: 'big', teams: ['a', 'b'].map(id => ({ id, name: id, color: '#888888' })), modes: [], minPlayers: 4, maxPlayers: 8 }] }
  const ways = (seats: number) => ['Free for all', 'Teams'].filter(way => matches(game, { ...noFilters, seats, picked: { feature: [way] } }))
  assert.deepEqual([ways(0), ways(2), ways(8)], [['Free for all', 'Teams'], ['Free for all'], ['Teams']])
  const counts = options([game], { ...noFilters, seats: 8 }, facets.find(({ id }) => id === 'feature')!)
  assert.deepEqual(['Free for all', 'Teams'].map(way => counts.find(({ value }) => value === way)?.count), [0, 1])
})

test('a map that was asked for by name has to fit too, and the game starts on a map that was asked for', () => {
  const [map] = byName('Cairn').maps
  const game = { ...byName('Cairn'), coreBytes: 10_000_000, maps: [{ ...map!, name: 'Market Day', minPlayers: 1, maxPlayers: 6, bytes: 20_000_000 },
    { ...map!, id: 'snow', name: 'Snow Field', minPlayers: 1, maxPlayers: 8, bytes: 5_000_000 }, { ...map!, id: 'far', name: 'Far Field', minPlayers: 1, maxPlayers: 8, bytes: 9_000_000 }] }
  const fits = (filters: Partial<typeof noFilters>) => matches(game, { ...noFilters, ...filters })
  assert.deepEqual([fits({ text: 'market day' }), fits({ text: 'market day', seats: 8 }), fits({ text: 'cairn field', seats: 8 }), fits({ text: 'market snow' })], [true, false, true, false])
  const maps = (filters: Partial<typeof noFilters>) => within(game, { ...noFilters, ...filters }).maps.map(({ name }) => name)
  assert.deepEqual(maps({}), ['Market Day', 'Snow Field', 'Far Field'])
  assert.deepEqual(maps({ seats: 8, size: 25 }), ['Snow Field', 'Far Field'])
  assert.deepEqual(maps({ text: 'far' }), ['Far Field'])
})

test('a length and several ways to play ask for one map that has them all', () => {
  const [map] = byName('Cairn').maps
  const sides = ['a', 'b'].map(id => ({ id, name: id, color: '#888888' }))
  const { minutes: _, fill: _fill, teamBalance: _balance, ...plain } = { ...map!, minPlayers: 2, maxPlayers: 4, teams: [], modes: [] }
  const game: Game = { ...byName('Cairn'), minutes: [5, 10], maps: [{ ...plain, name: 'Relay' }, { ...plain, id: 'double', name: 'Double', teams: sides, minutes: [20, 30] },
    { ...plain, id: 'training', name: 'Training', fill: 'a' }] }
  const maps = (filters: Partial<typeof noFilters>) => within(game, { ...noFilters, ...filters }).maps.map(({ name }) => name)
  assert.deepEqual(maps({ picked: { feature: ['Teams'] } }), ['Double'])
  assert.deepEqual(maps({ picked: { feature: ['Bots'] } }), ['Training'])
  assert.equal(matches(game, { ...noFilters, picked: { feature: ['Teams', 'Bots'] } }), false)
  assert.deepEqual(maps({ minutes: 10 }), ['Relay', 'Training'], 'a map that says nothing is as long as its game')
  assert.equal(matches(game, { ...noFilters, minutes: 10, text: 'double' }), false)
  // A short mode says nothing about the round the map starts with.
  const quick = { id: 'quick', name: 'Quick', description: 'Shorter.', format: 'Teams', teams: sides, settings: [], minutes: [5, 8] as [number, number] }
  const short = (minutes?: [number, number]) => matches({ ...game, minutes, maps: [{ ...plain, modes: [quick] }] }, { ...noFilters, minutes: 10 })
  assert.deepEqual([short([20, 30]), short(undefined), short([5, 10])], [false, false, true])
  const says = (minutes?: [number, number], own?: [number, number]) => {
    const map = { ...plain, minutes: own, modes: [quick] }
    return mapLength({ ...game, minutes, maps: [map] }, map)
  }
  assert.deepEqual([says([20, 30]), says(undefined), says([20, 30], [10, 15])], [[5, 30], undefined, [5, 15]])
  const same = { ...game, minutes: [5, 10] as [number, number], maps: [plain] }
  assert.equal(mapLength(same, plain), undefined, 'the game says it already')
  assert.deepEqual(mapLength({ ...same, maps: [plain, { ...plain, minutes: [20, 30] }] }, plain), [5, 10], 'beside a longer map it says so')
  const counts = options([game], { ...noFilters, picked: { feature: ['Teams'] } }, facets.find(({ id }) => id === 'feature')!)
  assert.equal(counts.find(({ value }) => value === 'Bots')?.count, 0)
})

test('a round belongs to its own day on the calendar', () => {
  const at = (day: number, hour: number) => new Date(2026, 4, day, hour).getTime()
  assert.equal(lately(at(10, 8), at(10, 22)), 'today')
  assert.equal(lately(at(10, 22), at(11, 0) + 1_800_000), 'yesterday')
  assert.equal(lately(at(7, 23), at(10, 1)), '3 days ago')
})

test('the number beside a value counts the games that have it and answer the other questions', () => {
  const filters = { ...noFilters, seats: 4, picked: { genre: ['Racing'], feature: ['Playable alone'] } }
  for (const facet of facets) for (const { value, count, on } of options(invented, filters, facet)) {
    const picked = on ? filters.picked : facet.all ? toggled(filters.picked, facet.id, value) : { ...filters.picked, [facet.id]: [value] }
    assert.equal(count, find({ ...filters, picked }).length, `${facet.label}: ${value}`)
  }
})

test('every order is steady and turns around', () => {
  const [small, large] = [arrange(invented, { sort: 'size', down: false }, shelf), arrange(invented, { sort: 'size', down: true }, shelf)]
  assert.ok(downloadRange(small[0]!)[0] <= downloadRange(small.at(-1)!)[0])
  assert.equal(downloadRange(large[0]!)[0], downloadRange(small.at(-1)!)[0])
  assert.deepEqual(names(arrange(invented, { sort: 'played', down: true }, { ...shelf, played: { cairn: 5, kiln: 9 } })).slice(0, 2), ['Kiln', 'Cairn'])
  const named = names(arrange([...invented].reverse(), { sort: 'name', down: false }, shelf))
  assert.deepEqual(named, [...named].sort((a, b) => a.localeCompare(b)))
  const level = names(arrange(invented, { sort: 'played', down: true }, shelf))
  assert.deepEqual(level, [...level].sort((a, b) => a.localeCompare(b)), 'games that are equal stand by name')
})

test('what this device keeps is ordered by the room it takes here', () => {
  const held = (bytes: number) => ({ bytes, coreBytes: 1, core: true, maps: [], mapBytes: {} })
  const own: Shelf = { ...shelf, kept: { cairn: held(3), kiln: held(1), 'two-keys': held(2) } }
  assert.deepEqual(names(arrange(shelved(invented, 'cached', own), { sort: 'size', down: false }, own, true)), ['Kiln', 'Two Keys', 'Cairn'])
})

test('a tab holds the favorites or what this device keeps', () => {
  const own: Shelf = { ...shelf, favorites: ['cairn', 'gone'], kept: { kiln: { bytes: 1, coreBytes: 1, core: true, maps: [], mapBytes: {} } } }
  assert.deepEqual(names(shelved(invented, 'favorites', own)), ['Cairn'])
  assert.deepEqual(names(shelved(invented, 'cached', own)), ['Kiln'])
  assert.equal(shelved(invented, 'explore', own).length, invented.length)
  assert.equal(firstView.tab, 'home')
})

test('favorites survive a profile that holds something else', () => {
  const from = (value: unknown) => loadProfile({ ...browser, get: () => JSON.stringify(value) }).favorites
  assert.deepEqual(from({}), [])
  assert.deepEqual(from({ favorites: 'cairn' }), [])
  assert.deepEqual(from({ favorites: ['cairn', 5, 'kiln', 'cairn'] }), ['cairn', 'kiln'])
})

test('a game that leaves an answer out is counted, and shows when somebody asks for it', () => {
  const quiet = invented.filter(game => !game.platforms?.length).length
  assert.ok(quiet > 0)
  const wanted = { ...noFilters, picked: { platform: ['windows'] } }
  assert.deepEqual(silentGames(invented, wanted), { count: quiet, about: 'what it runs on' })
  assert.equal(find({ ...wanted, unsaid: true }).length, find(wanted).length + quiet)
  assert.equal(silentGames(invented, noFilters).count, 0)
})

test('a section shows whole rows, and its large card leaves no gap', () => {
  for (let columns = 1; columns <= 10; columns++) for (let total = 1; total <= 30; total++) for (const lead of [false, true]) {
    const { shown, span, flat } = laidOut(total, columns, 3, lead), at = `${total} games in ${columns} columns${lead ? ' with a large one' : ''}`
    assert.ok(shown >= 1 && shown <= total && span <= columns, at)
    // The cells that the cards take, in the rows they stand in.
    const cells = shown - Number(span > 0) + span * (flat || !span ? 1 : 2)
    if (total >= columns) assert.equal(cells % columns, 0, at)
    else assert.equal(shown, total, at)
  }
  assert.deepEqual(laidOut(0, 5, 3, true), { shown: 0, span: 0 })
})

test('the nearest game takes over from one that leaves, also when its whole section goes', () => {
  const lists = [['a', 'b'], ['c', 'd', 'e'], ['f', 'g']]
  assert.deepEqual(successors(lists, 'd'), ['e', 'c', 'f', 'g', 'b', 'a'])
  assert.deepEqual(successors(lists, 'a'), ['b', 'c', 'd', 'e', 'f', 'g'])
  assert.deepEqual(successors(lists, 'g'), ['f', 'e', 'd', 'c', 'b', 'a'])
})

test('closed sections survive a profile that holds something else', () => {
  const from = (value: unknown) => loadProfile({ ...browser, get: () => JSON.stringify(value) }).folded
  assert.equal(from({}), undefined)
  assert.equal(from({ folded: 'new' }), undefined)
  assert.deepEqual(from({ folded: ['new', 5] }), ['new'])
})

test('the page of a game starts on the map it was found by, whatever the player looks for after that', () => {
  const [map] = byName('Cairn').maps
  const game = { ...byName('Cairn'), maps: [{ ...map!, minPlayers: 1, maxPlayers: 2 }, { ...map!, id: 'big', name: 'Big', minPlayers: 2, maxPlayers: 8 }] }
  const found = (filters: Partial<typeof noFilters>) => docOf(game, states.games!, { ...noFilters, ...filters }).map
  assert.deepEqual([found({ seats: 6 }), found({ text: 'big' }), found({ seats: 2 }), found({})], ['big', 'big', undefined, undefined], 'only where that differs from the usual one')
  const looking = { ...states.games!, page: 'games' as const, view: { ...firstView, tab: 'explore' as const, text: 'zebra' } }
  assert.deepEqual([startIn(game, looking)?.id, startIn(game, looking, 'big')?.id], [map!.id, 'big'])
})
