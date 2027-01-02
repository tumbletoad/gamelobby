import type { Game } from '../sdk/index'
import { undecided } from './bindings'
import { found, joined, loadProfile, profileKey, type Profile } from './profile'
import { drop, newest, roundKeys, stored } from './rounds'
import { app, browser, offKey, toldKey, type Store } from './store'

const taken = /^gamelobby\.round\.[0-9a-z.-]{1,60}$/

/** Setting by setting, so a key chosen under one port joins a volume chosen under another. What somebody decided here stays, also a reset.
 *  Whoever has something there is an old player, whatever the app took them for. See `markPlayer`. */
function mergeGames(catalog: Game[], old: Profile['games'], own: Profile['games']): Profile['games'] {
  const games = { ...old, ...own }
  for (const id of Object.keys(games)) {
    const player = { ...old[id]?.player, ...own[id]?.player }, local = { ...undecided(catalog, id, old[id]?.local, own), ...own[id]?.local }
    games[id] = { ...old[id], ...own[id], player, local }
    for (const kind of ['player', 'local'] as const) if (!Object.keys(games[id]![kind]!).length) delete games[id]![kind]
  }
  if (old.arena?.aim !== 'new') games.arena = { ...games.arena, aim: 'old' }
  return games
}

/** Earlier versions of the app kept everything under the page's address. Brings along what this one still holds, and clears it here.
 *  What the app has already wins. An older history says nothing about a choice for the new one: true when the player should hear that it is off. */
export function takeOlder(catalog: Game[], to = app, from: Store = browser): boolean {
  if (!to?.older) return false
  try {
    const rounds = stored(from, roundKeys(from).filter(key => taken.test(key)))
    const profile = found(from), stopped = !from.history(), here = profile !== 'nothing' || rounds.some(({ round }) => round.game === 'Arena')
    // A profile nobody can read stays where it is. It tells only once that somebody was here.
    if (profile !== 'profile' && !rounds.length && !stopped && (profile === 'nothing' || loadProfile(to).games.arena?.aim === 'old')) return false
    // What nobody can read is not overwritten without a word.
    if (found(to) === 'damaged') return false
    // Without an Arena that says which of its controls are shared, a choice from there could undo one for every shooter.
    if (loadProfile(from).games.arena?.local && !catalog.some(({ id, controls }) => id === 'arena' && controls)) return false
    const mine = stored(to)
    // An interrupted start left some of these in both places.
    const all = new Map([...rounds, ...mine].map(entry => [entry.key, entry]))
    const kept = new Set(newest([...all.values()]).map(({ key }) => key))
    to.change({
      ...drop(mine.map(({ key }) => key).filter(key => !kept.has(key))),
      ...Object.fromEntries(rounds.filter(({ key }) => kept.has(key)).map(({ key, round }) => [key, JSON.stringify(round)])),
      ...here && { [profileKey]: joined(to, from, (old, own) => mergeGames(catalog, old, own)) },
      // Whoever played before knows about the history, and hears now if it is off.
      [toldKey]: '1'
    })
    from.change({ ...drop(roundKeys(from)), ...profile === 'profile' && { [profileKey]: null }, [offKey]: null })
    return !to.history() && !stopped
  } catch {
    // Nothing was lost. The next start tries again.
    return false
  }
}
