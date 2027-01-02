import type { Catalog } from '../../sdk/catalog'
import type { Command, Room } from '../../shared/protocol'
import { connectRoom } from '../../web/network'

declare global {
  interface Window { probe: ReturnType<typeof exercise>; catalog: Catalog }
}

function exercise() {
  const state = {
    id: '', room: null as Room | null, opens: 0, drops: 0, error: '', ticks: [] as number[],
    readyDuringDrop: false, privateFieldsSeen: false, views: 0
  }
  const invite = new URLSearchParams(location.hash.slice(1))
  const code = invite.get('join')
  const spectator = invite.has('watch') ? true : undefined
  const target = code ? 'ws://' + location.host + '/ws?slot=' + (spectator ? 'viewer' : 'guest') : undefined
  const network = connectRoom(window.catalog, {
    onOpen() {
      if (++state.opens > 1) return
      network.send(code ? { type: 'join', name: spectator ? 'Watcher' : 'Guest', code, spectator } : { type: 'create', name: 'Leader' })
    },
    onEvent(event) {
      if ('token' in event) state.privateFieldsSeen = true
      if (event.type === 'error') state.error = event.code
      if (event.type === 'state') {
        state.id = event.selfId
        state.room = event.room
      }
      if (event.type === 'data') {
        const { payload } = event
        if (spectator) {
          if (payload.length !== 1 || payload[0] !== 42) throw new Error('Spectator received player data')
          state.views++
          return
        }
        if (event.sender !== 'server' || payload.length !== 5) throw new Error('Unexpected game message')
        state.ticks.push(new DataView(payload.buffer, payload.byteOffset, payload.length).getUint32(1))
      }
    },
    onReconnecting() {
      state.drops++
      if (state.readyDuringDrop && state.room?.match) {
        network.send({ type: 'ready', matchId: state.room.match.id })
      }
    },
    onClose(reason) { state.error = reason }
  }, target)
  return {
    state, command: (command: Command) => network.send(command), close: network.close,
    act(value: number) {
      network.send({ type: 'data', matchId: state.room!.match!.id, payload: Uint8Array.of(value) })
    }
  }
}

window.probe = exercise()
