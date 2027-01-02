import { accepts, type GameDefinition, type Value } from '../sdk/catalog'
import { record } from './protocol'

export const accountPath = '/accounts'
/** On the catalog of a page that has an account service at its own address. It says how a code reaches the player: a local trial sends no mail. */
export const accountsHeader = 'X-GameLobby-Accounts'
export type CodeRoute = 'mail' | 'terminal'
export const codeRoute = (value: string | null): CodeRoute | undefined => value === 'mail' || value === 'terminal' ? value : undefined
export const accountBytes = 1024
export const settingsPath = accountPath + '/settings'
export const settingsBytes = 16 * 1024
/** A snapshot of up to 12 KiB goes along with up to 16 KiB of what the service reviews. */
export const snapshotBytes = 32 * 1024, reviewedBytes = 16 * 1024
export const sessionMs = 8 * 60 * 60 * 1000
const clockSkewMs = 2 * 60 * 1000

export type AccountRequest =
  | { type: 'request'; email: string }
  | { type: 'verify'; challenge: string; code: string }
  | { type: 'status' }
  | { type: 'revoke' }

export type AccountReply =
  | { type: 'pending'; challenge: string }
  | { type: 'session'; token: string; expiresAt: number }
  | { type: 'active' | 'revoked' | 'invalid' | 'busy' }

export function opaque(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value)
}

// A deliberately narrow ASCII subset. Only the domain is case-insensitive.
function mailbox(value: unknown) {
  if (typeof value !== 'string' || value.length > 254) return
  const [local, domain, extra] = value.split('@')
  if (!domain || extra !== undefined || !local || local.length > 64 ||
      !/^[a-zA-Z0-9_+.-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return
  const labels = domain.split('.')
  if (labels.length < 2 || labels.some(label => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return
  return local + '@' + domain.toLowerCase()
}

export function accountRequest(value: unknown): AccountRequest | undefined {
  if (!record(value)) return
  const { type, challenge, code } = value
  const size = Object.keys(value).length
  if (size === 2 && type === 'request') {
    const email = mailbox(value.email)
    if (email) return { type, email }
  }
  if (size === 3 && type === 'verify' && opaque(challenge) && typeof code === 'string' && /^[0-9]{8}$/.test(code)) {
    return { type, challenge, code }
  }
  if (size === 1 && (type === 'status' || type === 'revoke')) return { type }
}

export function accountReply(value: unknown, status: number, request: AccountRequest['type']): AccountReply | undefined {
  if (!record(value)) return
  const { type, challenge, token, expiresAt } = value
  const size = Object.keys(value).length
  if (size === 1 && type === 'busy' && status === 429) return { type }
  if (size === 1 && type === 'invalid' && status === 400) return { type }
  if (status !== 200) return
  if (request === 'request' && type === 'pending' && size === 2 && opaque(challenge)) return { type, challenge }
  if (request === 'verify' && type === 'session' && size === 3 && opaque(token) &&
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt)) {
    const now = Date.now()
    if (expiresAt > now && expiresAt <= now + sessionMs + clockSkewMs) return { type, token, expiresAt }
  }
  if (size === 1 && ((request === 'status' && type === 'active') || (request === 'revoke' && type === 'revoked'))) {
    return { type }
  }
}

/** Both endpoints independently select portable fields from their reviewed manifests. */
export interface SyncCatalog {
  games: readonly Pick<GameDefinition, 'id' | 'playerSettings' | 'localSettings'>[]
  fields: Record<string, { player?: readonly string[]; local?: readonly string[] }>
}

type Theme = 'system' | 'dark' | 'light'
type Scope = 'player' | 'local'
type Overrides<Reset> = Partial<Record<Scope, Record<string, Value | Reset>>>
interface Choices<Reset, Favorites, Hidden = Reset> {
  theme?: Theme | Reset
  games?: Record<string, Overrides<Hidden>>
  favorites?: Favorites
}
type FavoriteChanges = { add?: string[]; remove?: string[] }
/** A null inside `games` is a stored choice that the reader's catalog does not accept. It differs from no choice, so that nobody replaces it unaware. */
export type Preferences = Choices<never, string[], null>
export type PreferenceChanges = Choices<null, FavoriteChanges>
/** The games a service knows and the fields it reviews. A field outside this is not without a choice there: the service cannot tell. */
export type Reviewed = Record<string, Partial<Record<Scope, string[]>>>
export type SettingsRequest =
  | { type: 'read' }
  | { type: 'update'; version: number; changes: PreferenceChanges }
  | { type: 'erase'; version: number }
export type SettingsReply =
  | { type: 'settings'; version: number; preferences: Preferences; reviewed: Reviewed }
  | { type: 'invalid' | 'busy' | 'conflict' }

export function settingsVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function scalar(value: unknown): value is Value {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e9) ||
    (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value))
}

function gameId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(id) && !(id in Object.prototype)
}

const fieldId = (id: unknown): id is string => typeof id === 'string' && /^[a-z][a-zA-Z0-9-]{0,47}$/.test(id) && !(id in Object.prototype)
const fieldLimit = { player: 32, local: 96 }

/** What goes along with every snapshot, so it has to fit beside the largest one. */
export function reviewedBy({ games, fields }: SyncCatalog): Reviewed {
  const result: Reviewed = Object.fromEntries(games.map(game => [game.id, Object.fromEntries((['player', 'local'] as const).flatMap(scope => {
    const ids = game[`${scope}Settings`].map(({ id }) => id).filter(id => fields[game.id]?.[scope]?.includes(id))
    return ids.length ? [[scope, ids]] : []
  }))]))
  if (!reviewed(result)) throw new RangeError('The sync catalog names too many games or fields')
  return result
}

function reviewed(value: unknown): value is Reviewed {
  return record(value) && Object.entries(value).every(([id, scopes]) => gameId(id) && record(scopes) && Object.entries(scopes).every(([scope, ids]) =>
    (scope === 'player' || scope === 'local') && Array.isArray(ids) && ids.length <= fieldLimit[scope] && ids.every(fieldId) && new Set(ids).size === ids.length)) &&
    JSON.stringify(value).length <= reviewedBytes
}

type Mode = 'stored' | 'read' | 'patch'

function favorites(value: unknown, mode: Mode, sync?: SyncCatalog) {
  const known = (id: string) => sync?.games.some(game => game.id === id)
  const list = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= 128 &&
    ids.every(gameId) && new Set(ids).size === ids.length
  if (mode !== 'patch') {
    if (!list(value)) return
    return mode === 'stored' ? value : value.filter(known)
  }
  if (!record(value) || Object.keys(value).some(key => key !== 'add' && key !== 'remove')) return
  const { add = [], remove = [] } = value
  if (!list(add) || !list(remove) || (!add.length && !remove.length) ||
      add.some(id => remove.includes(id)) || ![...add, ...remove].every(known)) return
  return { add: [...add], remove: [...remove] }
}

function overrides(id: string, game: unknown, mode: Mode, sync?: SyncCatalog) {
  if (!gameId(id) || !record(game) || Object.keys(game).some(key => key !== 'player' && key !== 'local')) return
  const manifest = sync?.games.find(g => g.id === id)
  const allowed = sync?.fields[id]
  const patch = mode === 'patch'
  if (patch && (!manifest || !allowed)) return
  const result: Overrides<null> = {}
  for (const scope of ['player', 'local'] as const) {
    if (!Object.hasOwn(game, scope)) continue
    const values = game[scope]
    if (!record(values) || Object.keys(values).length > fieldLimit[scope]) return
    const fields = scope === 'player' ? manifest?.playerSettings : manifest?.localSettings
    for (const [key, entry] of Object.entries(values)) {
      if (!fieldId(key) ||
          !(scalar(entry) || (mode !== 'stored' && entry === null))) return
      const field = fields?.find(f => f.id === key)
      const reviewed = field && allowed?.[scope]?.includes(key)
      const fits = mode === 'stored' || (reviewed && (entry === null || accepts(field, entry)))
      if (patch && !fits) return
      if (!fits && !reviewed) continue
      const group = result[scope] ??= {}
      group[key] = fits ? entry : null
    }
  }
  return result
}

// Keep older settings on disk when the installed catalog changes. Only return
// values the current catalog accepts, and null for the others in a reviewed
// field. Writes must match every field or fail.
export function preferences(value: unknown, mode: 'stored' | 'read', sync?: SyncCatalog): Preferences | undefined
export function preferences(value: unknown, mode: 'patch', sync: SyncCatalog): PreferenceChanges | undefined
export function preferences(value: unknown, mode: Mode, sync?: SyncCatalog) {
  if (!record(value) || Object.keys(value).some(key => key !== 'theme' && key !== 'games' && key !== 'favorites')) return
  const result: Choices<null, string[] | FavoriteChanges> = {}
  const patch = mode === 'patch'
  if (Object.hasOwn(value, 'favorites')) {
    const ids = favorites(value.favorites, mode, sync)
    if (!ids) return
    result.favorites = ids
  }
  if (Object.hasOwn(value, 'theme')) {
    const theme = value.theme
    if (theme !== 'light' && theme !== 'dark' && theme !== 'system' && !(patch && theme === null)) return
    result.theme = theme
  }
  if (Object.hasOwn(value, 'games')) {
    if (!record(value.games) || Object.keys(value.games).length > 32) return
    for (const [id, game] of Object.entries(value.games)) {
      const fields = overrides(id, game, mode, sync)
      if (!fields) return
      if (!Object.keys(fields).length) continue
      const games = result.games ??= {}
      games[id] = fields
    }
  }
  if (patch && !Object.keys(result).length) return
  // The accepted alphabet is ASCII. Leave room for the wire envelope. A value that
  // is shorter than null counts as null, so what fits in storage also fits when a
  // catalog cannot read it.
  const size = JSON.stringify(result, (_, entry) => typeof entry !== 'object' && JSON.stringify(entry).length < 4 ? null : entry).length
  if (size <= 12 * 1024) return result
}

export function settingsRequest(value: unknown, sync: SyncCatalog): SettingsRequest | undefined {
  if (!record(value)) return
  const { type, version } = value
  const size = Object.keys(value).length
  if (type === 'read' && size === 1) return { type }
  if (!settingsVersion(version) || version === Number.MAX_SAFE_INTEGER) return
  if (type === 'erase' && size === 2) return { type, version }
  if (type === 'update' && size === 3) {
    const changes = preferences(value.changes, 'patch', sync)
    if (changes) return { type, version, changes }
  }
}

export function settingsReply(value: unknown, status: number, input: SettingsRequest, sync: SyncCatalog): SettingsReply | undefined {
  if (!record(value)) return
  const { type, version } = value
  const size = Object.keys(value).length
  if (size === 1 && type === 'busy' && status === 429) return { type }
  if (size === 1 && type === 'invalid' && status === 400) return { type }
  if (size === 1 && type === 'conflict' && status === 409 && input.type !== 'read') return { type }
  if (size !== 4 || status !== 200 || type !== 'settings' || !settingsVersion(version) || !reviewed(value.reviewed) ||
      (input.type !== 'read' && version !== input.version + 1)) return
  if (input.type === 'erase' && (!record(value.preferences) || Object.keys(value.preferences).length)) return
  const visible = preferences(value.preferences, 'read', sync)
  if (visible) return { type, version, preferences: visible, reviewed: value.reviewed }
}
