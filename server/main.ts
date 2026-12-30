import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { gzipSync } from 'node:zlib'
import { attachRooms } from './rooms'

const files = [
  ['/', 'index.html', 'text/html'],
  ['/app.css', 'app.css', 'text/css'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/arena/', 'arena/index.html', 'text/html'],
  ['/arena/game.js', 'arena/game.js', 'text/javascript']
]
const assets = new Map(await Promise.all(files.map(async ([path, file, type]) => {
  const raw = await readFile(new URL(file, import.meta.url))
  return [path, { raw, gzip: gzipSync(raw), type }] as const
})))

const server = createServer((req, res) => {
  const path = req.url?.split('?')[0] ?? ''
  const asset = assets.get(path)
  if (!asset || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404).end()
    return
  }
  const game = path.startsWith('/arena/')
  const compressed = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')
  const payload = compressed ? asset.gzip : asset.raw
  const policy = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    ...(game ? [
      "frame-ancestors 'self'", "sandbox allow-scripts allow-pointer-lock", "connect-src 'none'"
    ] : [
      "frame-ancestors 'none'", "connect-src 'self'", "frame-src 'self'", "font-src 'self' data:"
    ])
  ]
  res.writeHead(200, {
    'Content-Type': asset.type + '; charset=utf-8',
    'Content-Length': payload.byteLength,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': policy.join('; '),
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
    'Vary': 'Accept-Encoding',
    ...(compressed && { 'Content-Encoding': 'gzip' })
  })
  res.end(req.method === 'HEAD' ? undefined : payload)
})
attachRooms(server)

const host = process.env.HOST ?? (process.argv.includes('--lan') ? '0.0.0.0' : '127.0.0.1')
const port = Number(process.env.PORT ?? 4200)
server.listen(port, host, () => {
  const address = server.address()
  if (!address || typeof address === 'string') return
  const names = host === '0.0.0.0'
    ? Object.values(networkInterfaces()).flatMap(list =>
        list?.filter(a => a.family === 'IPv4' && !a.internal).map(a => a.address) ?? [])
    : [host]
  if (!names.length) console.warn('No LAN address found. Check your network connection.')
  for (const name of names) {
    const authority = name.includes(':') ? '[' + name + ']' : name
    console.log('GameLobby  http://' + authority + ':' + address.port + '/')
  }
})
