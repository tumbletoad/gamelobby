import { loadProfile, profileKey, type Profile } from './profile'
import { drop, newest, roundKeys, stored } from './rounds'
import { app, browser, offKey, toldKey, type Store } from './store'

const taken = /^gamelobby\.round\.[0-9a-z.-]{1,60}$/

/** Setting by setting, so a key chosen under one port joins a volume chosen under another. */
function mergeGames(old: Profile['games'], own: Profile['games']): Profile['games'] {
  const games = { ...old, ...own }
  for (const id of Object.keys(games)) {
    for (const kind of ['player', 'local'] as const) {
      const values = { ...old[id]?.[kind], ...own[id]?.[kind] }
      if (Object.keys(values).length) games[id] = { ...games[id], [kind]: values }
    }
  }
  return games
}

/** Earlier versions of the app kept everything under the page's address. Brings along what this one still holds, and clears it here.
 *  What the app has already wins. An older history says nothing about a choice for the new one: true when the player should hear that it is off. */
export function takeOlder(to = app, from: Store = browser): boolean {
  if (!to?.older) return false
  try {
    const rounds = stored(from, roundKeys(from).filter(key => taken.test(key)))
    const profile = from.get(profileKey), stopped = !from.history()
    if (profile === null && !rounds.length && !stopped) return false
    const old = loadProfile(from), own = loadProfile(to)
    const merged = to.get(profileKey) === null ? old : { ...own, name: own.name || old.name, games: mergeGames(old.games, own.games) }
    const mine = stored(to)
    // An interrupted start left some of these in both places.
    const all = new Map([...rounds, ...mine].map(entry => [entry.key, entry]))
    const kept = new Set(newest([...all.values()]).map(({ key }) => key))
    to.change({
      ...drop(mine.map(({ key }) => key).filter(key => !kept.has(key))),
      ...Object.fromEntries(rounds.filter(({ key }) => kept.has(key)).map(({ key, round }) => [key, JSON.stringify(round)])),
      ...profile !== null && { [profileKey]: JSON.stringify(merged) },
      // Whoever played before knows about the history, and hears now if it is off.
      [toldKey]: '1'
    })
    from.change({ ...drop(roundKeys(from)), [profileKey]: null, [offKey]: null })
    return !to.history() && !stopped
  } catch {
    // Nothing was lost. The next start tries again.
    return false
  }
}
