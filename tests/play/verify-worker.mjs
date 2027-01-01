import { isMainThread } from 'node:worker_threads'

// Preloaded only by --verify. Each match has its own authority worker. A
// disposal error can arrive after the host has returned everyone to the
// party. Wait for exit, when all the worker's reports have been delivered.
if (isMainThread) process.on('worker', worker => {
  let failed = null
  worker.on('message', report => {
    if (report?.type === 'failed') failed ??= report.operation === 'stop' ? 'dispose' : 'simulation'
  })
  worker.once('exit', code => {
    if (process.connected) process.send({ failed, code })
  })
})
