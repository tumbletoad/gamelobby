import { parentPort, workerData } from 'node:worker_threads'
import type { AuthorityFactory } from '../sdk/authority'
import type { Match } from '../shared/protocol'
import { simulation, type Request } from './room/simulation'

const port = parentPort!
const { url, match }: { url: string; match: Match } = workerData
// Only the host's fixed, reviewed package URL reaches this worker.
const { createAuthority }: { createAuthority: AuthorityFactory } = await import(url)
const dispatch = simulation(createAuthority, match, report => {
  if (report.type === 'data') port.postMessage(report, [report.payload.buffer as ArrayBuffer])
  else port.postMessage(report)
})
port.on('message', (request: Request) => {
  dispatch(request)
  if (request.type === 'stop') port.close()
})
port.postMessage({ type: 'online' })
