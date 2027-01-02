import { accepts, preferredMode, resolveMode, type Catalog, type ComputerPlayer, type Game, type InputMethod, type Player, type Selection, type Setting, type Stat } from '../sdk/index'
import { seatedPlayers, type LoadingReport, type Room } from '../shared/protocol'
import type { LoadFailure } from './frame'

export { launchBlocker } from '../shared/protocol'

export type GameMap = Game['maps'][number]
export type Contender = ComputerPlayer & { bot?: true }

export type NumberField = Extract<Setting, { kind: 'number' }>

/** Decimal places, also of a number that is written as 1e-7. */
function places(value: number): number {
  const [digits = '', exponent = '0'] = String(value).split('e')
  return Math.max(0, (digits.split('.')[1] ?? '').length - Number(exponent))
}

/** What a number field comes to after an entry, moved by some steps. Without text nobody typed. Undefined when nothing changes: a value
 *  that came from elsewhere becomes a choice as soon as somebody types it. */
export function entered(field: NumberField, value: number, text: string | null, steps = 0, elsewhere = false): number | undefined {
  const typed = text?.trim() ? Number(text.replace(',', '.')) : NaN
  const wanted = Number.isFinite(typed) ? typed : value
  const next = !steps && accepts(field, wanted) ? wanted : snap(field, wanted + steps * field.step)
  return next !== value || elsewhere && Number.isFinite(typed) ? next : undefined
}

/** The nearest value a setting accepts. Undefined when there is none to be found, so nothing else leaves the page. */
export function snap(field: NumberField, value: number): number | undefined {
  const { min, max, step } = field
  if (value <= min) return min
  if (value >= max) return max
  const near = min + Math.round((value - min) / step) * step
  // Without the noise of a sum like 0.1 + 0.2. JavaScript writes no more than a hundred places.
  const digits = Math.max(places(min), places(step))
  const plain = digits > 100 ? near : Number(near.toFixed(digits))
  // A last step may lie a hair beyond the largest value.
  if (plain >= max) return max
  return [plain, near, value].find(number => accepts(field, number))
}

/** Everyone in a match. Bots score and win, but never hold a seat in the party. */
export function contenders(players: Player[], bots: ComputerPlayer[] = []): Contender[] {
  return [...players, ...bots.map(bot => ({ ...bot, bot: true as const }))]
}

export function findGame(catalog: Catalog, gameId: string): Game | undefined {
  return catalog.games.find(game => game.id === gameId)
}

/** A map with the rules of the mode it is played in. */
export function findMap(catalog: Catalog, { gameId, mapId, modeId }: Pick<Selection, 'gameId' | 'mapId' | 'modeId'>): GameMap | undefined {
  const map = findGame(catalog, gameId)?.maps.find(map => map.id === mapId)
  return map && resolveMode(map, modeId)
}

/** What a mode of a map is called. A map with one way to play may leave it unnamed. */
export const modeName = (map: GameMap, modeId?: string) =>
  modeId === undefined ? map.modeName : map.modes?.find(({ id }) => id === modeId)?.name

/** A map from the catalog as a party with this wish would play it. */
export function wished(map: GameMap, preference?: string): { map: GameMap; mode?: string } {
  const modeId = preferredMode(map, preference)
  return { map: resolveMode(map, modeId) ?? map, mode: modeName(map, modeId) }
}

/** Every mode a party can ask for, once each. The first map that has it gives the name. */
export function askable({ games }: Catalog): { id: string; name: string }[] {
  const modes = games.flatMap(game => game.maps.flatMap(map => map.modes ?? []))
  return modes.filter(({ id }, index) => modes.findIndex(mode => mode.id === id) === index)
}

/** Says so when a map does not have the mode the party asked for. A default by the same name is no other mode to a player. */
export function fallback(catalog: Catalog, map: GameMap, preference?: string): string {
  const wish = askable(catalog).find(({ id }) => id === preference)
  if (!wish || map.modes?.some(({ id }) => id === wish.id) || map.modeName?.toLowerCase() === wish.name.toLowerCase()) return ''
  return `No ${wish.name} on ${map.name}. It plays ${map.modeName ?? 'its default'}.`
}

/** The choices that stay with a party from game to game. Each one shows as soon as some map has a use for it. */
export function partyFields(catalog: Catalog, map: GameMap): Setting[] {
  const modes = askable(catalog)
  const teams = catalog.games.some(game => game.maps.some(({ teams, modes }) => teams.length > 1 || modes?.some(mode => mode.teams.length > 1)))
  return [
    ...modes.length ? [{ id: 'mode', label: 'Mode', kind: 'choice' as const, default: '', description: map.modeName && `The default on ${map.name} is ${map.modeName}.`,
      options: [{ value: '', label: 'Map default' }, ...modes.map(({ id, name }) => ({ value: id, label: name }))] }] : [],
    ...teams ? [{ id: 'teams', label: 'Teams', kind: 'choice' as const, default: 'default', description: map.teams.length > 1 ? undefined : 'Applies when teams play each other.',
      options: [{ value: 'default', label: 'Reset on each map' }, { value: 'keep', label: 'Keep the same' }, { value: 'shuffle', label: 'Shuffle each match' }] }] : []
  ]
}

/** Nobody knows their team before the launch. A single team, where everyone plays together, has nothing to draw. */
export const teamsAreDrawn = ({ teamPolicy }: Room, { teams }: GameMap) => teamPolicy === 'shuffle' && teams.length > 1

/** Where a party starts in a game it goes to. A map the host already chose there stays as long as it holds everyone.
 *  Otherwise the first one they can play now, then the first with room for more friends. */
export function openingMap({ maps }: Game, party: number, current?: string): GameMap | undefined {
  const roomy = maps.filter(map => map.maxPlayers >= party)
  return roomy.find(map => map.id === current) ?? roomy.find(map => map.minPlayers <= party) ?? roomy[0] ?? maps[0]
}

/** Everyone in the party, with this player. People on an open server came by themselves. */
export const partySize = (room: Room | null) => !room || room.publicServer ? 0 : room.players.length

export const tooSmall = 'Some friends will sit out'

/** Why no game here is for a party of this size, and what helps. */
export function unfit(games: Game[], size: number): string {
  const maps = games.flatMap(({ maps }) => maps)
  if (maps.every(({ maxPlayers }) => maxPlayers < size)) return `No game here holds all ${size} of you. Pick any, and some friends sit out.`
  const more = Math.min(...maps.map(({ minPlayers }) => minPlayers).filter(min => min > size)) - size
  return `No game here is for ${size === 1 ? 'one player' : `exactly ${size}`}. Invite ${more === 1 ? 'one more friend' : `${more} more friends`}.`
}

/** Every party size a game has a map for, such as "2 or 4 players". */
export function partySizes(maps: Pick<GameMap, 'minPlayers' | 'maxPlayers'>[]): string {
  const spans: [number, number][] = []
  for (const { minPlayers: min, maxPlayers: max } of [...maps].sort((a, b) => a.minPlayers - b.minPlayers)) {
    const last = spans.at(-1)
    if (last && min <= last[1] + 1) last[1] = Math.max(last[1], max)
    else spans.push([min, max])
  }
  const words = spans.map(([min, max]) => min === max ? `${min}` : `${min} to ${max}`)
  const end = words.pop() ?? ''
  return `${words.length ? words.join(', ') + ' or ' : ''}${end} ${end === '1' ? 'player' : 'players'}`
}

export const players = (map: Pick<GameMap, 'minPlayers' | 'maxPlayers'>) => partySizes([map])

const inputNames: Record<InputMethod, string> = {
  'keyboard-mouse': 'keyboard and mouse', keyboard: 'keyboard', pointer: 'mouse', gamepad: 'gamepad', touch: 'touch'
}

/** What a game is played with, or nothing when it does not say. */
export const playedWith = ({ inputs = [] }: Game) => inputs.map(input => inputNames[input]).join(' or ')

/** A caution for a touch screen without a mouse. Only the player knows what else is connected, so it never stops anyone. */
export function inputCaution(game: Game | undefined): string {
  if (!game?.inputs?.length || game.inputs.some(input => input === 'touch' || input === 'gamepad')) return ''
  if (!matchMedia('(any-pointer: coarse)').matches || matchMedia('(any-pointer: fine)').matches) return ''
  return `${game.name} needs a ${playedWith(game)}. This device may not have one.`
}

/** The game setting that brings bots to this map. */
function fillRule(game: Game, map: GameMap) {
  const id = map.teams.length ? map.teamBalance?.fill : map.fill
  return game.settings.find(setting => setting.id === id)
}

export type Cap = { field: Setting & { kind: 'number' }; seats: number }

/** How the setting for bots looks on a map with fewer seats than it can ask for. The room keeps the host's number for larger maps.
 *  When the seats are not a number the setting can take, the field stays as it is. */
export function seatCap(game: Game, map: GameMap): Cap | undefined {
  const rule = fillRule(game, map), seats = map.maxPlayers
  if (rule?.kind !== 'number' || rule.max <= seats) return
  const fits = seats >= rule.min && (seats - rule.min) % rule.step === 0
  return { field: fits ? { ...rule, max: seats } : rule, seats }
}

/** The number the setting for bots asks for now. At 0 nobody joins. */
function filling({ gameSettings }: Room, game: Game, map: GameMap) {
  const rule = fillRule(game, map)
  return { rule, minimum: rule ? Number(gameSettings[rule.id] ?? rule.default) : 0 }
}

/** The sizes of the teams as a match would start. Without teams, everyone counts as one. */
function filled(sizes: number[], { rule, minimum }: ReturnType<typeof filling>, maxPlayers: number): number[] {
  const final = [...sizes]
  if (!minimum) return final
  // A toggle has no minimum of its own.
  const each = Math.max(...sizes, Math.ceil((rule?.kind === 'number' ? minimum : 0) / sizes.length))
  let open = Math.min(maxPlayers, each * sizes.length) - sum(sizes)
  while (open-- > 0) final[final.indexOf(Math.min(...final))]!++
  return final
}
const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, 0)
const level = (count: number, teams: number) => Array.from({ length: teams }, (_, index) => Math.floor((count + index) / teams))
const teamSizes = (room: Room, map: GameMap, players: Player[]) => teamsAreDrawn(room, map) ? level(players.length, map.teams.length)
  : map.teams.map(team => players.filter(player => player.team === team.id).length)

/** What the host can expect on launching, with the size of every side. Bots are named only when the game says how many join. */
export function company(room: Room, game: Game, map: GameMap): { bots: number; alone: boolean; sides: number[] } {
  const count = room.seats.length, fill = filling(room, game, map)
  const sides = filled(map.teams.length ? teamSizes(room, map, seatedPlayers(room)) : [count], fill, map.maxPlayers)
  const bots = sum(sides) - count
  return { bots, alone: !!fill.rule && !bots && count === 1, sides }
}

/** A caution when a map that asks for equal teams would start without them, and one way to fix it. It never stops a launch.
 *  Players who move come first. Only the host can change the rule that fills the teams. */
export function unevenTeams(room: Room, game: Game, map: GameMap, selfId: string): string {
  const { hostId } = room, players = seatedPlayers(room)
  const { teams, teamBalance, maxPlayers } = map
  if (teamBalance?.target !== 'equal' || teams.length < 2) return ''
  const sizes = teamSizes(room, map, players), fill = filling(room, game, map)
  const { rule, minimum } = fill
  // Without company it is practice, not a match with uneven teams.
  if (!minimum && players.length < 2) return ''

  const gap = (sizes: number[]) => Math.max(...sizes) - Math.min(...sizes)
  const final = filled(sizes, fill, maxPlayers)
  if (!gap(final)) return ''

  /** What the host can do about teams that players cannot make more even. */
  const setting = (sizes: number[]) => {
    const limit = Math.floor(maxPlayers / teams.length) * teams.length
    if (!rule || Math.max(...sizes) * teams.length > limit) return ''
    if (rule.kind === 'toggle') return minimum ? '' : `Turn on "${rule.label}" to even them out.`
    if (rule.kind !== 'number') return ''
    // The highest number this setting can take, up to a limit.
    const reach = (limit: number) => rule.min + Math.floor((Math.min(limit, rule.max) - rule.min) / rule.step) * rule.step
    // A full map without a remainder is even too, however high the number is.
    const best = reach(limit === maxPlayers ? rule.max : limit)
    // Nothing in between may fit. At 0 the teams stay as the players chose them.
    if (best < 0 || best < rule.min || !best && gap(sizes)) return ''
    return `Set "${rule.label}" ${!minimum && best === reach(rule.max) ? 'above 0' : `to ${best}`} to even them out.`
  }

  const largest = sizes.indexOf(Math.max(...sizes)), smallest = sizes.indexOf(Math.min(...sizes))
  // A long list would push Launch away, and these two say enough.
  const shown = teams.length > 4 ? [final.indexOf(Math.max(...final)), final.indexOf(Math.min(...final))] : teams.keys()
  const counts = teamsAreDrawn(room, map) ? `${Math.min(...final)} to ${Math.max(...final)} players each`
    : [...shown].map(index => `${teams[index]!.name} ${final[index]}`).join(', ')
  const facts = `Uneven teams${minimum ? ' after filling' : ''}: ${counts}.`
  const best = level(players.length, teams.length)
  if (gap(sizes) > 1 && (gap(filled(best, fill, maxPlayers)) < gap(final) || setting(best))) {
    const own = teams.findIndex(team => team.id === players.find(player => player.id === selfId)?.team)
    const who = sizes[own] === sizes[largest] ? 'You' : `Someone in ${teams[largest]!.name}`
    return `${facts} ${who} can join ${teams[smallest]!.name}.`
  }
  const fix = selfId === hostId && setting(sizes)
  return fix ? `${facts} ${fix}` : facts
}

/** Where a device is while a round loads. Percent is absent when the game does not measure its preparation. */
export type LoadingStage = Pick<LoadingReport, 'step'> & Partial<LoadingReport>

/** The words for a stage. The number stands apart, so a screen reader hears each step once.
 *  Only a browser knows that it is downloading. The desktop app reads its own files, and a friend can use either. */
export function stageText({ step, percent }: LoadingStage, fetching = false): string {
  if (step === 'download' && percent !== 100) return fetching ? 'Downloading' : 'Loading'
  return percent === 100 && step === 'prepare' ? 'Almost ready' : 'Preparing'
}

/** Nothing at the end of a step, because the next one has begun. */
export const stagePercent = ({ percent }: LoadingStage) => percent == null || percent === 100 ? '' : `${percent}%`

/** What the player whose game did not load can do. Only what is known, never a guess about the device. */
export function loadAdvice(name: string, reason: Exclude<LoadFailure, 'graphics'>, desktop: boolean): string {
  switch (reason) {
    // The app reads every game from its own folder, also in a friend's party.
    case 'download': return `${name} did not finish downloading. ${desktop ? 'Restart GameLobby' : 'Check your connection'} and try again.`
    case 'verification': return `GameLobby could not verify the files for ${name}. Try again. If it keeps happening, ${
      desktop ? 'install or build GameLobby again' : 'ask the host to check the build'}.`
    case 'timeout': return `${name} took too long to load. Try again.`
    case 'startup': return `${name} could not start on this device. Try again${desktop ? '.' : ', or use another browser.'}`
  }
}

/** A viewer can stop watching and stay in the party. */
export function stoppedAdvice(name: string, reason: LoadFailure, watching = false) {
  const action = watching ? 'stop watching' : 'leave'
  return reason === 'graphics'
    ? `${name} reports a graphics problem on this device. Wait for the result or ${action}.`
    : `The game stopped on this device. You can stay for the result or ${action}.`
}

/** The game says so and GameLobby cannot check it, so it only keeps the next game from starting here by itself.
 *  Another tab or the app next to it does not share the pause. */
export const pausedAdvice = (name: string, desktop: boolean) => `Games are paused in this ${desktop ? 'window' : 'tab'} because ${name} reported a graphics problem.`

// Codes leave out the characters people confuse when they read one aloud.
const codeShape = /^[A-HJ-NP-Z2-9]{8}$/

export type Invitation = { code: string; link: URL | null }

/** Accept a bare code, a code with spaces, or a full link. */
export function readInvitation(text: string): Invitation | null {
  const link = URL.parse(text.trim())
  if (link && /^https?:$/.test(link.protocol)) {
    const code = codeIn(link.hash)
    return code ? { code, link } : null
  }
  const code = text.replace(/[\s-]/g, '').toUpperCase()
  return codeShape.test(code) ? { code, link: null } : null
}

/** The secret in a one-use link over the internet, or nothing. */
export const guestLink = (hash: string) => /^#guest=([\w-]{43})$/.exec(hash)?.[1] ?? ''

/** Keeps a one-use link for the page that a reload brings, outside the address. No other visit or tab can see it.
 *  Updated tells that page that the player already pressed Join. */
export const passLink = (link: string, updated: boolean) => history.replaceState({ link, updated }, '', location.pathname)

/** The link this page was opened with, or the one the page before it passed on. The browser keeps neither afterwards. */
export function takeLink(): { link: string; updated: boolean } {
  const link = guestLink(location.hash)
  const passed: { link?: string; updated?: boolean } | null = history.state
  if (link || passed) history.replaceState(null, '', link ? location.pathname : location.href)
  return link ? { link, updated: false } : { link: guestLink('#guest=' + passed?.link), updated: !!passed?.updated }
}

export function codeIn(hash: string): string {
  const code = new URLSearchParams(hash.slice(1)).get('join')?.trim().toUpperCase() ?? ''
  return codeShape.test(code) ? code : ''
}

/** A number of a result as its game means it. */
export const statText = (value: number, format?: Stat['format']) => format === 'percent' ? value + '%' : String(value)

export function megabytes(bytes: number): string {
  const size = bytes / 1_000_000
  return size < 0.1 ? 'under 0.1 MB' : `${size < 10 ? size.toFixed(1) : Math.round(size)} MB`
}
