import { placeIn, places, type Place, type Room } from '../documents'
import { Icon, type IconName } from './icons'

const looks: Record<Place, { label: string; icon: IconName; hint: string }> = {
  window: { label: 'Floating', icon: 'modal', hint: 'Show floating over the page' },
  page: { label: 'Page', icon: 'page', hint: 'Show as a page' },
  side: { label: 'Panel', icon: 'side', hint: 'Show beside the page' }
}

/** Where a game or a guide shows. Beside the tabs one of them is the place it has now. */
export const PlaceButtons = ({ at, room, onChoose }: { at?: Place; room?: Room; onChoose: (place: Place) => void }) => (
  <div class="places" role="group" aria-label="Show in">
    {places.map(place => {
      const { label, icon, hint } = looks[place], small = !!room && place === 'side' && placeIn(place, room) !== place
      return (
        <button key={place} type="button" class="button quiet" aria-pressed={at && at === place} disabled={small} title={small ? 'The window is too narrow for a panel' : hint}
          onClick={() => onChoose(place)}><Icon name={icon} /><span>{label}</span></button>
      )
    })}
  </div>
)
