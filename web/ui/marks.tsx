import type { Game, InputMethod, Platform } from '../../sdk/index'
import { inputLabels, platformNames } from '../library'
import { Icon, type IconName } from './icons'

const inputIcons: Record<InputMethod, IconName[]> = {
  'keyboard-mouse': ['keyboard', 'mouse'], keyboard: ['keyboard'], pointer: ['mouse'], gamepad: ['gamepad'], touch: ['touch']
}
/** The drawings for one system or one way to play, such as a keyboard with its mouse. */
export const iconsOf = (id: Platform | InputMethod): IconName[] => id in inputIcons ? inputIcons[id as InputMethod] : [id as Platform]

const Drawn = ({ id }: { id: Platform | InputMethod }) => <span class="mark-icons">{iconsOf(id).map(name => <Icon key={name} name={name} />)}</span>

/** Drawings beside each other say their names as one. With words, each has its own. A game that says nothing gets nothing, because a guess would mislead. */
function Marks<T extends Platform | InputMethod>({ ids = [], names, what, words }: { ids?: T[]; names: Record<T, string>; what: string; words?: boolean }) {
  if (!ids.length) return null
  if (words) return <ul class="marks words">{ids.map(id => <li key={id}><Drawn id={id} />{names[id]}</li>)}</ul>
  const all = ids.map(id => names[id]).join(', ')
  return <span class="marks" role="img" aria-label={`${what} ${all}`} title={all}>{ids.map(id => <Drawn key={id} id={id} />)}</span>
}

export const Platforms = ({ game, words }: { game: Game; words?: boolean }) => <Marks ids={game.platforms} names={platformNames} what="Runs on" words={words} />
export const Controls = ({ game, words }: { game: Game; words?: boolean }) => <Marks ids={game.inputs} names={inputLabels} what="Controls:" words={words} />
