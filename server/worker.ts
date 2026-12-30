import { parentPort, workerData } from 'node:worker_threads'
import type { AuthorityFactory } from '../sdk/authority'
import type { Match } from '../shared/protocol'
import { PortBudget } from './room/port'
import { simulation, type Request } from './room/simulation'

const port = parentPort!
const { url, match, pending }: { url: string; match: Match; pending: PortBudget['pending'] } = workerData
const budget = new PortBudget(match.players, pending)
// Only the host's fixed, reviewed package URL reaches this worker.
const { createAuthority }: { createAuthority: AuthorityFactory } = await import(url)
const dispatch = simulation(createAuthority, match, report => {
  if (report.type !== 'data') return port.postMessage(report)
  if (budget.claim('snapshot', report.playerId)) port.postMessage(report, [report.payload.buffer as ArrayBuffer])
}, url)
port.on('message', (request: Request) => {
  if (request.type === 'input') budget.received('input', request.id)
  dispatch(request)
  if (request.type === 'stop') port.close()
})
