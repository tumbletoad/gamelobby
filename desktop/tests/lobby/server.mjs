// A small lobby with the real server's contract: loopback page, catalog, strict socket origin, sandboxed game, worker.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import { WebSocketServer } from 'ws'

if (process.env.FAIL) {
  console.error(process.env.FAIL)
  process.exit(1)
}
const { REVISION = 'fixture-1', PORT = '4200' } = process.env
const read = file => readFile(new URL('site/' + file, import.meta.url))
const files = { '/': await read('index.html'), '/app.js': await read('app.js'), '/play/dummy/plain/': await read('game.html') }
const worker = new Worker(new URL('./worker.mjs', import.meta.url))
const answer = new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject))
const type = path => path.endsWith('.js') ? 'text/javascript' : 'text/html'

// Stands in for the relay side of the real server. It connects to nothing and never gives a link,
// because a copied one would replace what is on the clipboard of whoever runs this test.
const heard = []
const timers = []
const tell = (state, rest) => process.parentPort.postMessage({ type: 'internet-state',
  state: { state, error: null, links: [], until: null, guests: [], ...rest } })
process.parentPort?.on('message', ({ data }) => {
  if (data.type === 'timer-setup') return void timers.push(data)
  if (data.type === 'sharing-port') return
  heard.push(data)
  if (data.type === 'internet-open') data.code.startsWith('X') ? tell('off', { error: 'refused' }) : tell('on', { until: Date.now() + 7_200_000 })
  if (data.type === 'internet-close') tell('off')
  if (data.type === 'internet-link') process.parentPort.postMessage({ type: 'internet-link', id: data.id, link: null, error: 'busy' })
})

const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0]
  if (path === '/catalog.json') {
    return res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ protocolVersion: 2, revision: REVISION, games: [] }))
  }
  // The page reads this, so it holds what was asked and no secret.
  if (path === '/internet') return res.end(JSON.stringify(heard.map(message => message.type)))
  if (path === '/timer') return res.end(JSON.stringify({ resources: process.resourcesPath, timers: timers.map(({ localKey, ...rest }) =>
    ({ ...rest, localKey: !/^[\w-]{43}$/.test(localKey) ? 'wrong' : heard[0] ? heard[0].localKey === localKey ? 'shared' : 'different' : 'own' })) }))
  if (path === '/worker') return res.end(await answer.catch(String))
  if (!files[path]) return res.writeHead(404).end()
  const policy = path.startsWith('/play/')
    ? "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-pointer-lock"
    : "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'"
  res.writeHead(200, { 'Content-Type': type(path) + '; charset=utf-8', 'Content-Security-Policy': policy }).end(files[path])
})
const sockets = new WebSocketServer({ noServer: true })
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://lobby')
  if (url.pathname !== '/ws' || (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  }
  sockets.handleUpgrade(req, socket, head, ws => {
    if (url.searchParams.get('revision') !== REVISION) return ws.close(4001, 'Different version')
    const mark = req.headers['x-gamelobby-owner']
    const owner = !mark ? 'no mark' : mark === (heard[0] ?? timers[0])?.localKey ? 'marked' : 'wrong mark'
    ws.on('message', data => ws.send(String(data) === 'owner' ? owner : REVISION + ' echoes ' + data))
  })
})
server.on('error', error => {
  console.error(`Could not listen on port ${PORT}. ${error.message}`)
  process.exit(1)
})
server.listen(Number(PORT), '127.0.0.1', () => {
  const { port } = server.address()
  if (process.env.ANNOUNCE !== 'console') process.parentPort?.postMessage({ type: 'listening', port })
  if (process.env.ANNOUNCE !== 'message') console.log(`GameLobby  http://127.0.0.1:${port}/`)
})
