import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'

export const locked = { accountsOnly: true, password: 'synthetic 🔐' }

/** Exercise admission scheduling and budgets without running a full party of scrypt jobs. */
export function simulatePasswords(t: TestContext) {
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const derive = t.mock.method(crypto, 'scrypt', (...args: Parameters<typeof crypto.scrypt>) => {
    queueMicrotask(() => args[4](null, Buffer.alloc(32, args[0] === locked.password ? 1 : 0)))
  })
  syncBuiltinESMExports()
  t.after(() => {
    derive.mock.restore()
    syncBuiltinESMExports()
  })
  return { calls: () => derive.mock.callCount(), advance: (ms: number) => { time += ms } }
}
