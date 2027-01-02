/** A map ships once, with its default rules and any additional modes. */
export const protocolVersion = 2 as const
export const packageLimit = 100_000_000
export const statLimit = 32

export type Value = string | number | boolean
export type Settings = Record<string, Value>
export interface Choice { value: string; label: string }
export type Setting = { id: string; label: string; description?: string } & (
  | { kind: 'toggle'; default: boolean }
  | { kind: 'choice'; default: string; options: Choice[] }
  | { kind: 'number'; default: number; min: number; max: number; step: number; unit?: string }
  | { kind: 'key'; default: string }
)

export interface Team { id: string; name: string; color: string }
export interface Stat {
  id: string
  label: string
  /** A displayed percentage uses the number as sent. For 34%, report 34. */
  format?: 'percent'
}
export type InputMethod = 'keyboard-mouse' | 'keyboard' | 'pointer' | 'gamepad' | 'touch'
/** Where a game was tested. Everything runs in a browser or the desktop app. */
export type Platform = 'windows' | 'macos' | 'linux' | 'android' | 'ios'

export interface ModeDefinition {
  id: string
  name: string
  description: string
  /** How players are grouped, e.g. "Two teams". */
  format: string
  /** Empty for individual play. */
  teams: Team[]
  /** Unit for the team's total, such as "Rounds won". Players have their own scores. */
  teamScoreLabel?: string
  /** Individual play only. This game setting gives the desired total including bots. */
  fill?: string
  /** Warn about unequal sides before launch. The optional fill names a game setting for bots. */
  teamBalance?: { target: 'equal'; fill?: string }
  /** Extra result columns for this ruleset. */
  stats?: Stat[]
  /** How long an ordinary round takes, from and to. */
  minutes?: [number, number]
  settings: Setting[]
}

/** The map itself supplies the default rules. Alternatives share its package and capacity. */
export interface MapDefinition extends ModeDefinition {
  image: string
  minPlayers: number
  maxPlayers: number
  /** Display name of the default mode. Required when alternatives are offered. */
  modeName?: string
  /** Each alternative supplies its own complete rules, in display order. */
  modes?: ModeDefinition[]
}

export interface GameDefinition {
  protocolVersion: typeof protocolVersion
  id: string
  name: string
  version: string
  description: string
  genre: string
  /** A few words players search for, such as "Co-op" or "Turn-based". */
  tags?: string[]
  platforms?: Platform[]
  /** How long an ordinary round takes, from and to. Without it the library reads the maps. */
  minutes?: [number, number]
  developer?: string
  /** The first release, as 2026-12-31. */
  released?: string
  /** Each option is sufficient for a full round. Omit when unspecified. */
  inputs?: InputMethod[]
  /** Top-level asset directories that can load while the game prepares the other files. */
  loadLast?: string[]
  image: string
  /** Result columns shared by every map. */
  stats?: Stat[]
  settings: Setting[]
  playerSettings: Setting[]
  /** Device preferences stay on the player's machine. */
  localSettings: Setting[]
  maps: MapDefinition[]
}

/** The lobby resolves image names and counts bytes when packaging a reviewed build. */
export interface Game extends GameDefinition {
  coreBytes: number
  /** What the maps count more than once together, because they use the same files. Absent when they share none. */
  sharedBytes?: number
  /** The bytes of a map leave out the files it takes from the core. */
  maps: (MapDefinition & { bytes: number })[]
}

export interface Catalog {
  protocolVersion: typeof protocolVersion
  revision: string
  games: Game[]
}

export interface Selection {
  gameId: string
  mapId: string
  /** Absent for the default rules. Frozen with the selection at launch. */
  modeId?: string
  gameSettings: Settings
  mapSettings: Settings
}

export interface Player {
  id: string
  name: string
  team: string | null
  settings: Settings
}

export interface Match extends Selection {
  id: string
  hostId: string
  players: Player[]
}

export type Scores = Record<string, number>

/** A portable preference can outlive a visit to a map without that mode. */
export function hasMode(catalog: Catalog, id: unknown): boolean {
  return typeof id === 'string' && catalog.games.some(game =>
    game.maps.some(map => map.modes?.some(mode => mode.id === id)))
}

export function preferredMode(map: MapDefinition, preference?: string): string | undefined {
  return map.modes?.find(mode => mode.id === preference)?.id
}

// Keep metadata such as package bytes. A different mode can remove any optional rule.
type ResolvedMap<T> = Omit<T, Exclude<keyof ModeDefinition, 'id' | 'name'>> & MapDefinition

/** Resolve from the original catalog entry. Unknown mode IDs must never silently select default rules. */
export function resolveMode<T extends MapDefinition>(map: T, modeId?: string): ResolvedMap<T> | undefined {
  if (modeId === undefined) return map
  const mode = map.modes?.find(m => m.id === modeId)
  if (!mode) return
  const active = { ...map, ...mode, id: map.id, name: map.name }
  // An individual alternative must not inherit team scores, bots or objective stats.
  if (!mode.teamBalance) delete active.teamBalance
  if (!mode.teamScoreLabel) delete active.teamScoreLabel
  if (!mode.fill) delete active.fill
  if (!mode.stats) delete active.stats
  return active
}

/** Pass the resolved rules that produced the result, even if the party has since switched. */
export function statColumns(game: GameDefinition, map: ModeDefinition): Stat[] {
  return [...(game.stats ?? []), ...(map.stats ?? [])]
}

export function defaults(fields: Setting[]): Settings {
  return Object.fromEntries(fields.map(field => [field.id, field.default]))
}

/** Physical key codes keep layouts independent. Escape always belongs to the browser. */
export function acceptsKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  return /^(Key[A-Z]|Digit[0-9]|Mouse[0-4]|Wheel(Up|Down)|Arrow(Up|Down|Left|Right)|Shift(Left|Right))$/.test(value)
    || /^Numpad([0-9]|Enter|Add|Subtract|Multiply|Divide|Decimal)$/.test(value)
    || ['Space', 'Tab', 'Enter', 'Backspace', 'Minus', 'Equal', 'BracketLeft', 'BracketRight',
        'Backslash', 'Semicolon', 'Quote', 'Backquote', 'Comma', 'Period', 'Slash',
        'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete', 'IntlBackslash'].includes(value)
}

// Subtraction can lose most of the low digits in a range such as 1000000 to 1000001
// by 0.001. On a near miss, compare the JSON decimals in a common integer unit.
function onDecimalStep(min: number, step: number, value: number): boolean {
  function decimal(n: number) {
    const [digits = '', exponent = '0'] = String(n).split('e')
    const [whole = '', fraction = ''] = digits.split('.')
    return { units: BigInt(whole + fraction), power: Number(exponent) - fraction.length }
  }
  const start = decimal(min)
  const increment = decimal(step)
  const point = decimal(value)
  const power = Math.min(start.power, increment.power, point.power)
  const scaled = (d: typeof start) => d.units * 10n ** BigInt(d.power - power)
  return (scaled(point) - scaled(start)) % scaled(increment) === 0n
}

export function accepts(field: Setting, value: unknown): value is Value {
  switch (field.kind) {
    case 'key': return acceptsKey(value)
    case 'toggle': return typeof value === 'boolean'
    case 'choice': return field.options.some(o => o.value === value)
    case 'number': {
      if (!Number.isFinite(field.min) || !Number.isFinite(field.max) ||
          !Number.isFinite(field.step) || field.step <= 0) return false
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max) return false
      // A count just below six would otherwise pass and become five when used for a roster.
      if (Number.isInteger(field.min) && Number.isInteger(field.step)) {
        return Number.isInteger(value) && (value - field.min) % field.step === 0
      }
      const steps = (value - field.min) / field.step
      if (!Number.isFinite(steps)) return false
      const nearest = Math.round(steps)
      // A tiny step can round to a different decimal when added to a large minimum.
      return Math.abs(nearest - steps) < 1e-8 || field.min + nearest * field.step === value ||
        onDecimalStep(field.min, field.step, value)
    }
  }
}

export function validSettings(fields: Setting[], values: unknown): values is Settings {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false
  return Object.keys(values).length === fields.length && fields.every(f =>
    Object.hasOwn(values, f.id) && accepts(f, (values as Settings)[f.id]))
}
