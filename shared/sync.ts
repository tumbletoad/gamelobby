import type { Game } from '../sdk/index'
import type { SyncCatalog } from './accounts'

/** What may leave this device besides the theme and the favourites, game by game. Somebody reviewed every field here. Add one only when
 *  it suits the player on any device:
 *  - Volume, headphones, graphics and the frame rate belong to one device.
 *  - Keys, mouse speed, zoom and field of view can come from the choice for a kind of game, which an account cannot hold yet.
 *    Half of somebody's controls would be worse than none. */
export const syncedFields: SyncCatalog['fields'] = {
  arena: { player: ['color'], local: ['crosshair', 'crosshairColor', 'damageNumbers', 'motion', 'autoSwitch'] }
}
export const portable = (games: readonly Game[]): SyncCatalog => ({ games, fields: syncedFields })
