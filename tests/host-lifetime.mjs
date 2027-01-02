import { isMainThread } from 'node:worker_threads'

// An interrupted test may never reach its finally block. End only its own
// temporary host when the runner disappears, even in the middle of a match.
if (isMainThread) {
  if (!process.connected) process.exit(0)
  process.once('disconnect', () => process.exit(0))
  process.on('message', message => {
    if (message === 'close-test-host') process.exit(0)
  })
  process.channel.unref()
}
