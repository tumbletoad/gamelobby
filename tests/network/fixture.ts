import { isMainThread } from 'node:worker_threads'
import type { AuthorityFactory } from '../../sdk/authority.ts'

// A tiny game for transport tests. The client can act but cannot choose the outcome or the recipient.
export const createAuthority: AuthorityFactory = (match, out) => {
  if (isMainThread) throw new Error('Expected an isolated worker')
  let tick = 0
  let player = ''
  let points = 0
  return {
    tickRate: 120,
    tick(n) {
      tick = n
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
      }
    }
  }
}
