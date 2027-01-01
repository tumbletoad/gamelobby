import { isMainThread } from 'node:worker_threads'

// Only preloaded by the soak test. CPU and resident bytes cover this server and
// its simulation threads. The scripted clients run in the test process instead.
if (isMainThread && process.send) {
  let time = performance.now()
  let cpu = process.cpuUsage()
  setInterval(() => {
    const now = performance.now()
    const usage = process.cpuUsage()
    const workMs = (usage.user + usage.system - cpu.user - cpu.system) / 1000
    process.send({ workMs, elapsedMs: now - time, bytes: process.memoryUsage.rss() })
    time = now
    cpu = usage
  }, 1000).unref()
}
