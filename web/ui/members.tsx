import type { Game } from '../../sdk/index'
import type { Proposal } from '../../shared/proposal'
import { selectedRoom, type Room } from '../../shared/protocol'
import type { Lobby, State } from '../lobby'
import { findMap } from '../rules'
import { Confirm } from './confirm'
import { Icon } from './icons'

type Standing = { tone: 'away' | 'out' | 'busy' | 'ready' | 'here'; text: string }

/** Where the files of the next round are for somebody, when that is worth a word. */
function filesOf({ downloads }: Room, id: string): string {
  const report = downloads[id]
  return typeof report === 'object' ? `downloading ${report.percent}%` : report === 'missing' ? 'not downloaded' : ''
}

/** While the party settles on a visit, what each of them does counts. */
function answered({ server, answers }: Proposal, id: string): Standing {
  const answer = answers[id]
  if (!answer) return { tone: 'here', text: 'Deciding' }
  if (answer.choice === 'pass') return { tone: 'out', text: 'Stays here' }
  if (answer.access === 'refused') return { tone: 'here', text: 'Not let in' }
  if (answer.access === 'needed' && (server.password || server.accountsOnly)) return { tone: 'here', text: server.password ? 'Needs password' : 'Needs to sign in' }
  return { tone: answer.access === 'approved' ? 'ready' : 'here', text: answer.choice === 'play' ? 'Plays' : 'Watches' }
}

/** The one thing worth knowing about a member right now. Nothing is said about somebody who is simply there. */
export function standing(room: Room, id: string): Standing {
  if (room.disconnected.includes(id)) return { tone: 'away', text: 'Reconnecting' }
  if (room.visiting?.members.includes(id)) return { tone: 'out', text: 'On a server' }
  if (room.proposal) return answered(room.proposal, id)
  if (!selectedRoom(room)) return { tone: 'here', text: '' }
  if (room.spectators.includes(id)) return { tone: 'here', text: 'Watching' }
  if (room.publicServer?.waiting.includes(id)) return { tone: 'here', text: 'Next round' }
  if (!room.seats.includes(id)) return { tone: 'out', text: room.publicServer ? room.publicServer.watchOnly.includes(id) ? 'Here to watch' : 'Not playing' : room.sittingOut.includes(id) ? 'Sitting out' : 'No place yet' }
  if (room.phase === 'loading') return room.ready.includes(id) ? { tone: 'ready', text: 'Ready' } : { tone: 'busy', text: 'Loading' }
  if (room.phase === 'playing') return { tone: 'busy', text: 'Playing' }
  const ready = room.readyUp.includes(id), words = [ready && 'ready', filesOf(room, id)].filter(Boolean).join(', ')
  return { tone: ready ? 'ready' : 'here', text: words.slice(0, 1).toUpperCase() + words.slice(1) }
}

/** Up to two letters that stand for a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/)
  return [words[0], words.length > 1 ? words.at(-1) : ''].map(word => [...word ?? ''].find(letter => /[\p{L}\p{N}]/u.test(letter)) ?? '').join('').toUpperCase() || '?'
}

/** A steady color for a player, the same on every device of the party. */
const hue = (id: string) => [...id].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 9973, 7) * 137 % 360

/** A picture of a member. The name always stands beside it, or in the list it belongs to. */
export function Avatar({ id, name, tone }: { id: string; name: string; tone?: Standing['tone'] }) {
  return <span class={tone ? `avatar ${tone}` : 'avatar'} style={{ '--hue': hue(id) }} aria-hidden="true">{initials(name)}</span>
}

const crewLimit = 6

/** The party or the open server on every page, under the tabs. */
export function Crew({ lobby, room }: { lobby: Lobby; room: Room }) {
  const shown = room.players.length > crewLimit ? room.players.slice(0, crewLimit - 1) : room.players
  const more = room.players.length - shown.length
  return (
    <button type="button" class="crew" aria-label={`${room.publicServer ? 'On this server' : 'In your party'}: ${shown.map(({ id, name }) => [name, standing(room, id).text].filter(Boolean).join(' ')).join(', ')}${more > 0 ? ` and ${more} more` : ''}`}
      onClick={() => lobby.show('party')}>
      {shown.map(({ id, name }) => {
        const { tone, text } = standing(room, id)
        return <span key={id} title={[name, text].filter(Boolean).join(', ')}><Avatar id={id} name={name} tone={tone} /></span>
      })}
      {more > 0 && <span class="avatar more">+{more}</span>}
    </button>
  )
}

/** What the round does when one of the others who play has to go. */
function without({ seats, hostId, phase }: Room, map?: Game['maps'][number]): string {
  if (phase === 'lobby' || !seats.some(id => id !== hostId)) return ''
  if (phase === 'loading') return 'The round stops when a player goes while it loads.'
  return map && seats.length <= map.minPlayers ? 'This round needs everyone who plays, so it ends when one of them goes.' : ''
}

/** Everyone in the party, whatever they do in the next round. */
export function Members({ lobby, state: { catalog, selfId, link, internet }, room }: { lobby: Lobby; state: State; room: Room }) {
  const isHost = room.hostId === selfId, open = !!room.publicServer, title = open ? 'On this server' : 'Members'
  const cost = isHost && room.match ? without(room, findMap(catalog, room.match)) : ''
  return (
    <section class="members" aria-label={title}>
      <header><h2>{title}</h2><span>{room.players.length}</span></header>
      {/* A long list scrolls by itself, so the keyboard has to get there. */}
      <ul tabIndex={room.players.length > 9 ? 0 : undefined}>
        {room.players.map(({ id, name }) => {
          const { tone, text } = standing(room, id), ping = room.ping[id]
          const tags = [id === selfId && 'you', id === room.hostId && 'host', internet?.guests.includes(id) && 'internet'].filter(Boolean).join(', ')
          return (
            <li key={id} class={id === selfId ? 'self' : ''}>
              <Avatar id={id} name={name} tone={tone} />
              <span class="who"><span class="name" title={name}>{name}</span>{tags && <span class="tags">{tags}</span>}</span>
              <span class={tone === 'away' ? 'state mistake' : 'state'}>{text || (ping == null ? '' : `${Math.round(ping)} ms`)}</span>
              {isHost && id !== selfId && link === 'online' && (
                <Confirm kind="quiet" icon="close" label={`${open ? 'Block' : 'Remove'} ${name}`} ask={`${open ? 'Block' : 'Remove'} ${name}?`}
                  onConfirm={() => {
                    lobby.dismiss()
                    lobby.send({ type: 'remove', playerId: id })
                  }} />
              )}
            </li>
          )
        })}
      </ul>
      {cost && <p class="note">{cost}</p>}
    </section>
  )
}

/** Marks a bot where a member has a picture. */
export const BotMark = () => <span class="avatar bot" aria-hidden="true"><Icon name="bot" /></span>
