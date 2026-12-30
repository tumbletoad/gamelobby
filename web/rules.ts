import type { Catalog, ComputerPlayer, Game, InputMethod, Player, Selection, Stat } from '../sdk/index'

export { launchBlocker } from '../shared/protocol'

export type GameMap = Game['maps'][number]
export type Contender = ComputerPlayer & { bot?: true }

/** Everyone in a match. Bots score and win, but never hold a seat in the party. */
export function contenders(players: Player[], bots: ComputerPlayer[] = []): Contender[] {
  return [...players, ...bots.map(bot => ({ ...bot, bot: true as const }))]
}

export function findGame(catalog: Catalog, gameId: string): Game | undefined {
  return catalog.games.find(game => game.id === gameId)
}

export function findMap(catalog: Catalog, { gameId, mapId }: Pick<Selection, 'gameId' | 'mapId'>): GameMap | undefined {
  return findGame(catalog, gameId)?.maps.find(map => map.id === mapId)
}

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

/** A hint after a game failed to start, not proof: a game may use WebGPU instead. */
export function has3d(): boolean {
  const context = document.createElement('canvas').getContext('webgl2')
  context?.getExtension('WEBGL_lose_context')?.loseContext()
  return !!context
}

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
