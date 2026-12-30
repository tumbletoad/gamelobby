import type { Catalog, ComputerPlayer, Game, Player, Selection } from '../sdk/index'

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

const handover = 'gamelobby.guest'
/** Keeps a one-use link for this tab's next page, so the address stays clean even if that page does not come. False without storage.
 *  Updated tells that page that the player already pressed Join. */
export function passLink(link: string, updated: boolean): boolean {
  try {
    sessionStorage.setItem(handover, link + (updated ? ' updated' : ''))
    return true
  } catch {
    return false
  }
}

/** The link this page was opened with, or the one the page before it left. It exists nowhere else afterwards. */
export function takeLink(): { link: string; updated: boolean } {
  const link = guestLink(location.hash)
  if (link) history.replaceState(null, '', location.pathname)
  try {
    const [passed = '', updated] = (sessionStorage.getItem(handover) ?? '').split(' ')
    sessionStorage.removeItem(handover)
    return link ? { link, updated: false } : { link: guestLink('#guest=' + passed), updated: updated === 'updated' }
  } catch {
    return { link, updated: false }
  }
}

export function codeIn(hash: string): string {
  const code = new URLSearchParams(hash.slice(1)).get('join')?.trim().toUpperCase() ?? ''
  return codeShape.test(code) ? code : ''
}

export function megabytes(bytes: number): string {
  const size = bytes / 1_000_000
  return size < 0.1 ? 'under 0.1 MB' : `${size < 10 ? size.toFixed(1) : Math.round(size)} MB`
}
