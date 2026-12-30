import { protocolVersion, type Catalog } from '../sdk/index'

/** What a page knows before a relay lets it in. */
export const noGames: Catalog = { protocolVersion, revision: '', games: [] }

/** A relay names itself. It has no lobby of its own, and without an accepted link it gives no games. */
export async function fetchCatalog(): Promise<{ catalog: Catalog; relay: boolean }> {
  const response = await fetch('/catalog.json', { cache: 'no-cache' })
  const relay = response.headers.has('X-GameLobby-Relay')
  if (!response.ok) {
    if (relay) return { catalog: noGames, relay }
    throw new Error(`The host answered ${response.status}.`)
  }
  const catalog: Catalog = await response.json()
  if (catalog.protocolVersion !== protocolVersion) throw new Error('The host runs another version. Reload to update.')
  return { catalog, relay }
}
