import { protocolVersion, type Catalog } from '../sdk/index'
import { compatibleCatalog, validDirectoryOrigin } from '../relay/directory/list'
import { accountsHeader, codeRoute, type CodeRoute } from '../shared/accounts'
import { shellRevision } from './release'

/** What a page knows before a relay lets it in. */
export const noGames: Catalog = { protocolVersion, revision: '', games: [] }

/** A relay names itself. It has no lobby of its own, and without an accepted link it gives no games. A host with an account service at
 *  this same address says so too, and how its codes arrive. */
export async function fetchCatalog(): Promise<{ catalog: Catalog; relay: boolean; directory?: string; accounts?: CodeRoute }> {
  const response = await fetch('/catalog.json', { cache: 'no-cache' })
  const relay = response.headers.has('X-GameLobby-Relay')
  if (!response.ok) {
    if (relay) return { catalog: noGames, relay }
    throw new Error(`The host answered ${response.status}.`)
  }
  const catalog: Catalog = await response.json()
  // The host can update between this page and this answer.
  if (catalog.protocolVersion !== protocolVersion || shellRevision && shellRevision !== catalog.revision) throw new Error('The host runs another version. Reload to update.')
  const accounts = !relay && !window.gamelobby ? codeRoute(response.headers.get(accountsHeader)) : undefined
  const operator = response.headers.get('GameLobby-Operator')
  if (operator && !relay && !window.gamelobby && !response.redirected && response.url === location.origin + '/catalog.json' &&
      validDirectoryOrigin(location.origin) && validDirectoryOrigin(operator) && operator !== location.origin && compatibleCatalog(catalog)) {
    return { catalog, relay, directory: operator, accounts }
  }
  return { catalog, relay, accounts }
}
