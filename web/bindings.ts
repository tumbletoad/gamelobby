import { accepts, acceptsKey, type ControlProfile, type Game, type Setting, type Settings, type SharedKey, type SharedNumber, type Value } from '../sdk/index'
import type { Profile } from './profile'
import { snap, type NumberField } from './rules'

export type Shared = SharedKey | SharedNumber | 'invertY'
type Key = Extract<Setting, { kind: 'key' }>

/** What a kind is called on its own, and for all of its games together. */
export const kinds: Record<ControlProfile, { name: string; every: string }> = {
  shooter: { name: 'Shooters', every: 'Every shooter' },
  racing: { name: 'Racing games', every: 'Every racing game' },
  strategy: { name: 'Strategy games', every: 'Every strategy game' },
  platformer: { name: 'Platformers', every: 'Every platformer' },
  sports: { name: 'Sports games', every: 'Every sports game' }
}

/** The profile keeps the choices for a kind as if it were a game, under an ID no game can have. An earlier version
 *  writes back everything it finds among the games and drops anything else, so there they survive a visit to one. */
export const placeOf = (kind: ControlProfile) => '@' + kind
/** What belongs to the mouse itself. */
export const mousePlace = '@mouse'
export const dpiRange = { min: 50, max: 64_000 }

const weapons = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const
const number = { kind: 'number', step: 0.01 } as const
/** Every action and number a game can share, in the order they are shown, with what most games use for it. */
const usual: readonly { group: string; fields: readonly (Setting & { id: Shared })[] }[] = [
  { group: 'Mouse', fields: [
    { ...number, id: 'sensitivity', label: 'Mouse sensitivity', shared: 'sensitivity', default: 1.25, min: 0.01, max: 10 },
    { ...number, id: 'zoomSensitivity', label: 'Zoom sensitivity', shared: 'zoomSensitivity', default: 1, min: 0.1, max: 3 },
    { ...number, id: 'fieldOfView', label: 'Field of view', shared: 'fieldOfView', default: 100, min: 60, max: 130, step: 1, unit: '°' },
    { id: 'invertY', label: 'Invert vertical look', kind: 'toggle', shared: 'invertY', default: false }] },
  { group: 'Movement', fields: keys(['forward', 'Move forward', 'KeyW'], ['back', 'Move back', 'KeyS'], ['left', 'Move left', 'KeyA'], ['right', 'Move right', 'KeyD'],
    ['jump', 'Jump', 'Space'], ['crouch', 'Crouch', 'KeyC'], ['sprint', 'Sprint', 'ShiftLeft']) },
  { group: 'Actions', fields: keys(['fire', 'Fire', 'Mouse0'], ['alternate', 'Alternate fire', 'Mouse2'], ['zoom', 'Zoom', 'Mouse2'], ['reload', 'Reload', 'KeyR'],
    ['melee', 'Melee', 'KeyV'], ['grenade', 'Grenade', 'KeyG'], ['use', 'Use', 'KeyE'], ['scoreboard', 'Show scores', 'Tab']) },
  { group: 'Weapons', fields: keys(['next', 'Next weapon', 'WheelDown'], ['previous', 'Previous weapon', 'WheelUp'], ['lastWeapon', 'Last used weapon', 'KeyQ'],
    ...weapons.map(n => [`weapon${n}`, `Weapon ${n}`, `Digit${n}`] as const)) }
]
const shared = new Map(usual.flatMap(({ fields }) => fields).map(field => [field.id, field]))
/** A choice for a kind, if it can be one at all. One that some of its games cannot use, such as a wheel where one has to hold the key,
 *  still counts for the others. */
export function choiceFor({ games }: Pick<Profile, 'games'>, kind: ControlProfile, name: string): Value | undefined {
  const field = shared.get(name as Shared), value = games[placeOf(kind)]?.local?.[name]
  return value !== null && field && (field.kind === 'key' ? acceptsKey(value) : accepts(field, value)) ? value : undefined
}
function keys(...list: (readonly [SharedKey, string, string])[]) {
  return list.map(([id, label, key]) => ({ id, label, kind: 'key' as const, shared: id, default: key }))
}
const arrows = { forward: 'ArrowUp', back: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' }
/** Where a kind has other habits. */
const habits: Partial<Record<ControlProfile, { keys?: Partial<Record<Shared, string>>; labels?: Partial<Record<Shared, string>> }>> = {
  racing: { labels: { forward: 'Accelerate', back: 'Brake or reverse', left: 'Steer left', right: 'Steer right' } },
  strategy: { keys: arrows },
  platformer: { keys: arrows }
}

export const sharedIn = (field: Setting): Shared | undefined => 'shared' in field ? field.shared : undefined
/** Keys, and everything about the mouse that games share. The rest of what a game keeps on a device is its own affair. */
export const isControl = (field: Setting) => field.kind === 'key' || !!sharedIn(field)
export const ofKind = (games: Game[], kind: ControlProfile) =>
  games.filter(game => game.controls === kind && game.localSettings.some(sharedIn))
export const kindsIn = (games: Game[]) => (Object.keys(kinds) as ControlProfile[]).filter(kind => ofKind(games, kind).length)
/** The kind a game takes its controls from. Without a shared setting there is nothing to take. */
export const kindOf = (game: Game) => game.controls && game.localSettings.some(sharedIn) ? game.controls : undefined

const usualName = (kind: ControlProfile, name: Shared) => habits[kind]?.labels?.[name] ?? shared.get(name)?.label
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
/** Whether a text tells more than a name already does. */
export const addsTo = (name: string, text: string) => words(text).some(word => !words(name).includes(word))

/** What a control is called: the name its kind has for it, because that is what carries over, and behind it what this game says, if that
 *  is something else. An action that only this game has keeps its own name. */
export interface Name { name: string; also?: string }
export function nameOf(game: Game, field: Setting): Name {
  const kind = kindOf(game), id = sharedIn(field), name = kind && id && usualName(kind, id)
  if (!name) return { name: field.label }
  return words(name).join(' ') === words(field.label).join(' ') ? { name } : { name, also: field.label }
}
export const said = ({ name, also }: Name) => also ? `${name} (${also})` : name
/** One name for an action of several games. What each of them calls it goes along only while they agree. */
export const saidOf = (names: Name[]) => names.every(({ also }) => also === names[0]!.also) ? said(names[0]!) : names[0]!.name

/** The settings of a kind that one of its games has, by group. Nobody can hold a wheel, so one game that needs to refuses it for all. */
export function baseGroups(games: Game[], kind: ControlProfile): { group: string; fields: Setting[] }[] {
  const used = ofKind(games, kind).flatMap(game => game.localSettings)
  return usual.map(({ group, fields }) => ({ group, fields: fields.flatMap((field): Setting[] => {
    const same = used.filter(other => sharedIn(other) === field.id)
    if (!same.length) return []
    const label = usualName(kind, field.id)!
    return [field.kind !== 'key' ? { ...field, label } : { ...field, label, default: habits[kind]?.keys?.[field.id] ?? field.default,
      ...same.some(other => other.kind === 'key' && other.hold) && { hold: true as const } }]
  }) })).filter(({ fields }) => fields.length)
}

/** One setting of a game: its value, what it would be without a choice for this game, and who decided. */
export interface Held {
  field: Setting
  value: Value
  /** What a reset in this game comes to: the choice for the kind, or the default of the game. */
  follows: Value
  /** The player chose it for this game. */
  own: boolean
  /** Without that, it comes from the player's choice for the kind. */
  based: boolean
  /** Worked out from what they chose, so entering the same is a new choice. */
  derived?: boolean
  /** The key they chose before this game wanted one to hold. It counts for nothing until a player chooses again. */
  refused?: string
}

/** Everything a game gets, from what the player chose and what the game declares. Nothing it works out is ever stored, so the order in
 *  which choices arrive makes no difference. The pages, their previews and resets, and the game itself all use this. */
export function hold(game: Game, profile: Pick<Profile, 'games'>): Held[] {
  const held = resolve(game, profile, profile.games[game.id]?.local), old = oldArena(game, profile, held)
  return old ? resolve(game, profile, old.own, old.first).map(one => one.own && one.value !== profile.games[game.id]?.local?.[one.field.id] ? { ...one, derived: true } : one) : held
}
/** The player's value for this game, then the one for its kind, then what the game starts with. Each only if the field takes it.
 *  A number from the kind goes to the nearest step of this game, because games count in steps of their own. */
function resolve(game: Game, profile: Pick<Profile, 'games'>, own: Choices | undefined, start: Settings = {}): Held[] {
  return game.localSettings.map(field => {
    const name = sharedIn(field), wish = name && game.controls && choiceFor(profile, game.controls, name), chosen = own?.[field.id]
    const near = field.kind === 'number' && typeof wish === 'number' ? snap(field, wish) : wish
    const based = accepts(field, near), follows = based ? near : field.default, first = start[field.id]
    return accepts(field, chosen) ? { field, value: chosen, follows, own: true, based } : { field, value: !based && accepts(field, first) ? first : follows, follows, own: false, based, ...field.kind === 'key' && acceptsKey(chosen) && { refused: chosen } }
  })
}
export const valuesOf = (held: Held[]): Settings => Object.fromEntries(held.map(({ field, value }) => [field.id, value]))

/** Null is the choice for no value of one's own, and is stored like any other. So an older profile that comes along later does not undo it. */
export type Choices = NonNullable<Profile['games'][string]['local']>
/** Choices for games, for a kind or for the mouse, by place. */
export type Edits = Record<string, Choices>
/** What a player enters for one place. A control is theirs from then on, also with the value it had, and has a way back beside it.
 *  Any other setting has no such mark, so there the default is no choice and a better one still arrives. */
export function choose(games: Game[], place: string, choices: Choices): Edits {
  const plain = games.find(({ id }) => id === place)?.localSettings.filter(field => !isControl(field)) ?? []
  return { [place]: Object.fromEntries(Object.entries(choices).map(([id, value]) => [id, plain.some(field => field.id === id && field.default === value) ? null : value])) }
}
export function apply(profile: Profile, edits: Edits): Profile {
  const changed = Object.entries(edits).map(([place, choices]) => [place, { ...profile.games[place], local: { ...profile.games[place]?.local, ...choices } }])
  return { ...profile, games: { ...profile.games, ...Object.fromEntries(changed) } }
}
/** What brings every control of a game to its default. Only what the kind would give counts here, not what the game has now. */
export const restore = (game: Game, profile: Profile): Choices => Object.fromEntries(
  hold(game, profile).filter(({ field }) => isControl(field)).map(({ field, follows }) => [field.id, follows === field.default ? null : field.default]))

/** The player's own choices for what a game shares, and whether its kind can take them. */
function shareable(profile: Profile, games: Game[], game: Game, kind: ControlProfile) {
  const fields = baseGroups(games, kind).flatMap(({ fields }) => fields)
  return hold(game, profile).flatMap(one => {
    const name = one.own && sharedIn(one.field), at = fields.find(({ id }) => id === name)
    return name ? [{ one, name, fits: !!at && accepts(at, one.value) }] : []
  })
}
/** Gives the choices for one game to its kind, as far as that does not have them yet and can take them. Of these, the game then follows
 *  wherever that comes to the same. Nothing to give is no edit. */
export function spread(profile: Profile, games: Game[], game: Game): Edits {
  const kind = kindOf(game)
  if (!kind) return {}
  const stored = profile.games[placeOf(kind)]?.local
  const choices = Object.fromEntries(shareable(profile, games, game, kind).flatMap(({ one, name, fits }) => fits && stored?.[name] !== one.value ? [[name, one.value]] : []))
  if (!Object.keys(choices).length) return {}
  const base = { [placeOf(kind)]: choices }
  const same = hold(game, apply(profile, base)).filter(({ field, value, follows, own }) => own && (sharedIn(field) ?? '') in choices && value === follows)
  return { ...base, [game.id]: Object.fromEntries(same.map(({ field }) => [field.id, null])) }
}
/** What does not go along, and the games that cannot use it. */
export function stays(profile: Profile, games: Game[], game: Game): { one: Held; games: string[] }[] {
  const kind = kindOf(game)
  return kind ? shareable(profile, games, game, kind).filter(({ fits }) => !fits).map(({ one, name }) => ({ one, games: ofKind(games, kind)
    .filter(other => other !== game && other.localSettings.some(field => sharedIn(field) === name && field.kind === 'key' && !accepts(field, one.value))).map(({ name }) => name) })) : []
}

/** Every two actions of a game that share a key. */
export const pairs = (held: Held[]): string[] => held.flatMap((one, at) => one.field.kind !== 'key' ? [] :
  held.slice(at + 1).filter(({ field, value }) => field.kind === 'key' && value === one.value).map(({ field }) => one.field.id + '/' + field.id))

/** `shared` names the action when both keys came with the kind, so that it can be solved there too. */
export interface Swap { place: string; id: string; name: Name; key: string; shared?: string }
/** The other actions of this game on the same key, and the one press that parts the first two. */
export function clash(game: Game, held: Held[], one: Held, before?: Settings): { others: Held[]; swap?: Swap } {
  const others = one.field.kind !== 'key' ? [] : held.filter(other => other !== one && other.field.kind === 'key' && other.value === one.value)
  return { others, ...others[0] && { swap: swapOf(game, held, one, others[0], before) } }
}

/** Whoever came last keeps the key, and the other one gets the key that became free. Without a memory of the last change,
 *  a key that is not at its default is the one that came. Both rows make the same offer. */
function swapOf(game: Game, held: Held[], one: Held, other: Held, before?: Settings): Swap | undefined {
  const [first, second] = held.indexOf(one) < held.indexOf(other) ? [one, other] : [other, one]
  const ways = [[first, second], [second, first]] as const
  const free = (key: unknown, { field }: Held) => key !== one.value && accepts(field, key) && !held.some(({ field, value }) => field.kind === 'key' && value === key)
  const offers = [...ways.map(([came, was]) => [before?.[came.field.id], came, was] as const), ...ways.map(([came, was]) => [came.field.default, came, was] as const)]
  const offer = offers.find(([key, , was]) => free(key, was))
  if (!offer) return
  const [key, came, was] = offer, shared = came.based && !came.own && !was.own && sharedIn(was.field)
  return { place: game.id, id: was.field.id, name: nameOf(game, was.field), key: String(key), ...shared && { shared } }
}

/** Whether a key for a kind arrives in each of its games that follow, and meets no other action there. */
const suits = (games: Game[], profile: Profile, kind: ControlProfile, name: string, key: string) => ofKind(games, kind).every(game => {
  const held = hold(game, apply(profile, { [placeOf(kind)]: { [name]: key } })), one = held.find(({ field }) => sharedIn(field) === name)
  return !one || one.own || one.value === key && !held.some(other => other !== one && other.field.kind === 'key' && other.value === key)
})

/** An action of a game, as another one may know it. */
const action = (field: Setting) => sharedIn(field) ?? '/' + field.label
export const actionsOf = (held: Held[]) => JSON.stringify(held.map(({ field }) => action(field)))

/** What the player has to know about a setting of a kind: the games that go their own way, and keys that meet another action. */
export function news(games: Game[], kind: ControlProfile, name: string, shown: Value, profile: Profile, before: Record<string, Settings> = {}) {
  const differ: { game: string; held: Held }[] = [], clashes: { same: string; actions: string; names: Name[][]; games: string[]; swaps: Swap[] }[] = []
  for (const game of ofKind(games, kind)) {
    const held = hold(game, profile), one = held.find(({ field }) => sharedIn(field) === name)
    if (!one) continue
    if (one.value !== shown) differ.push({ game: game.name, held: one })
    if (one.own) continue
    const { others, swap: alone } = clash(game, held, one, before[game.id])
    // A game that puts two actions on one key by itself means it. Any choice, also one that was taken back, can do it by accident.
    if (!others.some(other => one.based || other.own || other.based)) continue
    // A key that came with the kind is solved there, for all of its games at once. Unless one of them would get a new problem.
    const swap = alone?.shared && suits(games, profile, kind, alone.shared, alone.key) ? { ...alone, place: placeOf(kind), id: alone.shared } : alone
    // Games that meet the same problem share one line, and one press, whatever each of them calls the action. What that press changes is the
    // same action, for the kind or for each game alone. Otherwise every one of them has its own.
    const names = others.map(({ field }) => nameOf(game, field)), actions = actionsOf(others), { place, id, key } = swap ?? {}
    const all = place === placeOf(kind), same = JSON.stringify([actions, key, all, all ? id : held.flatMap(({ field }) => field.id === id ? action(field) : [])])
    const met = clashes.find(other => other.same === same)
    if (!met) {
      clashes.push({ same, actions, names: names.map(name => [name]), games: [game.name], swaps: swap ? [swap] : [] })
      continue
    }
    met.games.push(game.name)
    names.forEach((name, at) => met.names[at]!.push(name))
    if (swap && !all) met.swaps.push(swap)
  }
  return { differ, clashes: clashes.map(({ names, same, ...clash }) => ({ label: names.map(saidOf).join(' and '), ...clash })) }
}

/** Centimetres of mouse movement for a full turn. Sensitivity 1 turns 0.022 degrees per count. */
export const fullTurn = (sensitivity: number, dpi: number) => 360 / (0.022 * sensitivity * dpi) * 2.54
export function dpiOf({ games }: Pick<Profile, 'games'>): number | undefined {
  const dpi = games[mousePlace]?.local?.dpi
  return Number.isInteger(dpi) && Number(dpi) >= dpiRange.min && Number(dpi) <= dpiRange.max ? Number(dpi) : undefined
}

/** Until the end of 2026 Arena began with a sensitivity of 2, and with a zoom of 100 percent that kept the picture at the same pace. Now
 *  both count as in Counter-Strike and begin with 1.25 and 1. Arena was the only game, so whoever was here before (`old`) keeps the feeling
 *  they had, also of what they never touched, until they choose or reset it. Everybody is marked at once, so nobody is taken for an old player later.
 *  All of this can go, with the marks, as soon as nobody comes from a version of 2026. */
export function markPlayer(profile: Profile, old: boolean): Profile {
  const { arena } = profile.games
  return arena?.aim ? profile : { ...profile, games: { ...profile.games, arena: { ...arena, aim: old ? 'old' : 'new' } } }
}
const oldStart = { sensitivity: 2, zoomSensitivity: 100 }
/** What an old player chose and started with, in the numbers of today. A zoom in percent stays stored as it is until the player enters another,
 *  because what it comes to depends on the field of view that the game gets. Without a zoom that it shares, Arena itself is still the old one. */
function oldArena(game: Game, { games }: Pick<Profile, 'games'>, held: Held[]): { own: Choices; first: Settings } | undefined {
  const { arena } = games
  const zoom = game.localSettings.find((field): field is NumberField => field.id === 'zoomSensitivity' && field.kind === 'number' && !!field.shared)
  if (game.id !== 'arena' || !zoom) return
  const h = Math.tan(Number(held.find(({ field }) => field.id === 'fov')?.value ?? 100) * Math.PI / 360), k = Math.atan(0.75 * h) / Math.atan(0.75 * h / 2.6) / 2.6
  const today = <T extends Choices>({ zoomSensitivity: percent, ...rest }: T) => percent === undefined ? rest
    : { ...rest, zoomSensitivity: accepts({ ...zoom, min: 20, max: 200, step: 5 }, percent) ? snap(zoom, Math.round(Number(percent) * k) / 100) ?? zoom.default : percent }
  // Whoever took back a choice, here or for the kind, wants the default of today.
  const first = arena?.aim === 'old' ? Object.entries(oldStart).filter(([id]) => arena.local?.[id] !== null && (!game.controls || games[placeOf(game.controls)]?.local?.[id] !== null)) : []
  return { own: today({ ...arena?.local }), first: today(Object.fromEntries(first)) }
}
/** What an older profile may still say about a game: everything nobody decided here since, for the game itself or for its kind. */
export function undecided(games: Game[], id: string, older: Choices = {}, here: Profile['games']): Choices {
  const game = games.find(game => game.id === id), kind = game?.controls && here[placeOf(game.controls)]?.local
  const settled = (name: string) => game?.localSettings.some(field => field.id === name && kind?.[sharedIn(field) ?? ''] !== undefined) || here[id]?.local?.[name] !== undefined
  return Object.fromEntries(Object.entries(older).filter(([name]) => !settled(name)))
}

export const findHeld = (games: Game[], gameId: string, profile: Pick<Profile, 'games'>): Held[] => {
  const game = games.find(({ id }) => id === gameId)
  return game ? hold(game, profile) : []
}
