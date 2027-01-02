import { parentPort, workerData } from 'node:worker_threads'
import type { AuthorityFactory } from '../sdk/authority'
import type { Match } from '../shared/protocol'
import { PortBudget } from './room/port'
import type { Dispatch } from './room/host'
import { simulation } from './room/simulation'
import { desktopWake, type TimerReceipt } from './room/timer'

const port = parentPort!
const { url, match, pending, timer }: {
  url: string; match: Match; pending: PortBudget['pending']; timer?: TimerReceipt
} = workerData
delete workerData.timer
const budget = new PortBudget(match.players, pending)
const local = new AbortController()
// Only the host's fixed, reviewed package URL reaches this worker.
const { createAuthority }: { createAuthority: AuthorityFactory } = await import(url)
const dispatch = simulation(createAuthority, match, report => {
  if (report.type === 'data') {
    if (!budget.claim('snapshot', report.playerId)) return
  } else if (report.type === 'spectators') {
    if (!budget.claim('spectators')) return
  } else return port.postMessage(report)
  port.postMessage(report, [report.payload.buffer as ArrayBuffer])
}, url, timer && desktopWake(timer, local.signal))
const receive: Dispatch = request => {
  if (request.type === 'handoff') return local.abort()
  if (request.type === 'input') budget.received('input', request.id)
  dispatch(request)
  if (request.type === 'stop') port.close()
}
port.on('message', receive)
