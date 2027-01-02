import { isMainThread } from 'node:worker_threads'
import type { AuthorityFactory } from '../../sdk/authority.ts'

// A tiny game for transport tests. The client can act but cannot choose the outcome or the recipient.
export const createAuthority: AuthorityFactory = (match, out) => {
  if (isMainThread) throw new Error('Expected an isolated worker')
  let tick = 0
  let player = ''
  let points = 0
  let fault = false
  return {
    tickRate: 120,
    computerPlayers: match.mapId === 'bots' ? [{ id: 'bot-1', name: 'Iris', team: 'sea' }] : undefined,
    tick(n) {
      tick = n
      if (out.spectators) out.sendSpectators?.(Uint8Array.of(42))
      if (fault) throw new TypeError('Private message\n    at forged (file:///private:123:456)')
      if (player && points === 3) {
        out.finish({ [player]: points }, {}, player, { [player]: { jumps: 1 } })
      }
    },
    input(id, data) {
      if (data.length !== 1 || !match.players.some(p => p.id === id)) return
      switch (data[0]) {
        case 1:
          player = id
          out.update({ [id]: ++points })
          break
        case 2: {
          const echo = new Uint8Array(5)
          new DataView(echo.buffer).setUint32(1, tick)
          out.send(echo, id)
          break
        }
        case 3: throw new Error('Synthetic authority failure')
        case 4: process.exit(1)
        case 5: out.update({ 'bot-1': 2 }, { sea: 2 }); break
        case 6: out.finish({ 'bot-1': 3 }, { sea: 3 }, 'sea', { 'bot-1': { jumps: 1 } }); break
        case 7:
          out.send(Uint8Array.of(7), id)
          // Block only this fixture worker. A bounded kernel wait consumes no busy-loop CPU.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
          break
        case 8: fault = true; break
      }
    }
  }
}
