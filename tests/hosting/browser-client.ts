import type { Catalog } from '../../sdk/catalog'
import type { Command, Room } from '../../shared/protocol'
import { connectRoom, connectVisit, type Handlers, type VisitEntry } from '../../web/network'
import { listServers } from '../../web/network/directory'

declare global {
  interface Window { visitFixture: ReturnType<typeof exercise>; startVisitFixture: typeof exercise }
}

function channel() {
  return {
    room: null as Room | null, id: '', opens: 0, drops: 0, closed: '', errors: [] as string[],
    packets: [] as number[], privateFields: false
  }
}

function exercise(catalog: Catalog, operator: string) {
  const link = document.querySelector<HTMLAnchorElement>('#access')!
  const home = channel(), away = channel()
  let party: ReturnType<typeof connectRoom>
  let visit: ReturnType<typeof connectVisit>

  function handlers(state: ReturnType<typeof channel>): Handlers {
    return {
      onOpen() { state.opens++ },
      onReconnecting() { state.drops++ },
      onClose(reason) { state.closed = reason },
      onEvent(event) {
        if (/"(token|ticket|challenge|key|email|session)"\s*:|"password"\s*:\s*"|@example\.invalid/.test(JSON.stringify(event))) {
          state.privateFields = true
        }
        if (event.type === 'state') {
          state.id = event.selfId
          state.room = event.room
        }
        if (event.type === 'data') state.packets.push(...event.payload)
        if (event.type === 'error') state.errors.push(event.code)
      }
    }
  }

  function go(entry: VisitEntry) {
    visit = connectVisit(operator, catalog, {
      ...handlers(away),
      onAccess(url) {
        if (url) {
          const target = new URL(url)
          if (target.origin !== operator || target.pathname !== '/access' || target.search || !target.hash) {
            throw new Error('Invalid access destination')
          }
          link.href = url
        } else link.removeAttribute('href')
        link.hidden = !url
      }
    }, entry)
  }

  async function find() {
    const list = await listServers(location.origin, catalog, { gameId: 'example' })
    if (!list.ok || list.servers.length !== 1) throw new Error('Missing fixture server')
    return list.servers[0]
  }

  return {
    home, away,
    async solo() { go({ server: await find(), choice: 'play', name: 'Solo' }) },
    join(name: string, code?: string) {
      party = connectRoom(catalog, {
        ...handlers(home),
        onOpen() {
          if (++home.opens !== 1) return
          party.send(code ? { type: 'join', name, code } : { type: 'create', name, gameId: 'example' })
        },
        onVisit(invitation) {
          if (Object.keys(invitation).join() !== 'id') home.privateFields = true
          go({ invitation })
        }
      })
    },
    async propose() { party.send({ type: 'propose', server: await find() }) },
    send(command: Command) { party.send(command) },
    sendAway(command: Command) { visit.send(command) },
    leave() { visit.close() }
  }
}

window.startVisitFixture = exercise
