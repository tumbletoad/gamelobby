// A tiny served test page that uses the production admission and room code.
import type { Command, Room } from '../../shared/protocol'
import { connectRoom } from '../../web/network'
import { redeem } from '../../web/network/internet'

declare global {
  interface Window { visitor: ReturnType<typeof exercise> }
}

function exercise() {
  const invite = new URLSearchParams(location.hash.slice(1)).get('guest')
  history.replaceState(null, '', '/')
  const state = {
    id: '', room: null as Room | null, opens: 0, drops: 0, problem: '', ended: '',
    received: [] as number[], sockets: [] as string[]
  }
  let network: ReturnType<typeof connectRoom> | undefined
  let current: WebSocket | undefined
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      current = this
      state.sockets.push(String(url))
    }
  }

  async function join(name: string) {
    if (!invite) return 'no-link'
    const result = await redeem(invite)
    if (!result.ok) return result.reason
    const catalog = await (await fetch('/catalog.json')).json()
    network?.close()
    state.problem = ''
    network = connectRoom(catalog, {
      onOpen() {
        state.opens++
        if (!state.id) network!.send({ type: 'join', name, code: result.code })
      },
      onReconnecting() { state.drops++ },
      onEvent(event) {
        if ('token' in event || 'key' in event || 'ticket' in event) throw Error('A private field reached the game.')
        if (event.type === 'error') state.problem = event.code
        if (event.type === 'state') {
          state.id = event.selfId
          state.room = event.room
        }
        if (event.type === 'data') state.received.push(event.payload[0])
      },
      onClose(reason, cause) { state.ended = cause ?? reason }
    }, { admission: result.admission })
    return 'connecting'
  }
  return {
    state, join, interrupt: () => current!.close(4000), send(command: Command) { network!.send(command) },
    ready() { network!.send({ type: 'ready', matchId: state.room!.match!.id }) },
    play(input: number) {
      network!.send({ type: 'data', payload: Uint8Array.of(input), matchId: state.room!.match!.id })
    }
  }
}

window.visitor = exercise()
