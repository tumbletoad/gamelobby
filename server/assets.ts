import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import timers from 'node:timers/promises'
import { createGunzip } from 'node:zlib'
import { preloadHeader, validPreloadRate } from '../shared/package'
import { createDirectoryReader, localLobby, localRead, type Community } from './directory'
import type { CommunityVisits } from './visitor'
import { allowedHost } from './room/transport'

/** Built at the same time as the catalog. Only a game document has script hashes. */
export interface Route {
  file: string
  type: string
  gzip: boolean
  immutable: boolean
  hashes?: string[]
  bytes: number
  stored: number
}

function policy(hashes?: string[]) {
  return [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    "style-src 'self' 'unsafe-inline'",
    ...(hashes ? [
      "frame-ancestors 'self'", "sandbox allow-scripts allow-pointer-lock",
      "script-src 'wasm-unsafe-eval' " + hashes.map(h => `'sha384-${h}'`).join(' '),
      'worker-src blob:', 'img-src blob: data:', 'connect-src blob: data:', 'media-src blob: data:',
      'font-src blob: data:'
    ] : [
      "frame-ancestors 'none'", "script-src 'self'", "img-src 'self' data: blob:",
      "connect-src 'self' blob:", "frame-src 'self'", "font-src 'self' data:"
    ])
  ].join('; ')
}

function acceptsGzip(value = '') {
  return value.split(',').some(entry => /^gzip\s*(?:;\s*q\s*=\s*(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?$/i.test(entry.trim()))
}

// Pay for each slice before sending it, including the first one. A slow
// socket cannot accumulate credit to spend in a burst when it recovers.
function pace(kib: number, res: ServerResponse) {
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  const slice = Math.min(16 * 1024, kib * 32)
  return async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      for (let offset = 0; offset < chunk.length; offset += slice) {
        const bytes = chunk.subarray(offset, offset + slice)
        await timers.setTimeout(Math.ceil(bytes.length * 1000 / (kib * 1024)), undefined, { signal: controller.signal })
        yield bytes
      }
    }
  }
}

// A retry asks for the rest of a file. Support a single byte range, ignore
// unknown or multipart requests, and distinguish an unsatisfiable range (null).
function singleRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range)
  if (!match || !(match[1] || match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const last = match[1] && match[2] ? Number(match[2]) : Infinity
  if (last < start) return
  if (start >= size) return null
  return { start, end: Math.min(last, size - 1) }
}

export async function serveSite(root: URL, names: readonly string[] = [], community?: Community | CommunityVisits) {
  const directory = community && createDirectoryReader(community)
  // A directory alone cannot admit a visitor. Keep the address out of the shared build.
  const operator = community && 'acceptVisit' in community && typeof community.acceptVisit === 'function' &&
    typeof community.startGroup === 'function' ? community.origin : undefined
  const routes: Record<string, Route> = JSON.parse(await readFile(new URL('routes.json', root), 'utf8'))
  // Site filenames encode the SHA-384 digest of the decoded bytes. Bind
  // descriptors to the index served by this host, even after a restart.
  const index = /^site\/([\w-]{64})(?:\.gz)?$/.exec(routes['/files.json']?.file)?.[1]
    ?.replaceAll('-', '+').replaceAll('_', '/')
  return function serve(req: IncomingMessage, res: ServerResponse) {
    if (!allowedHost(req.headers.host, names)) {
      res.writeHead(421, { 'Cache-Control': 'no-store' }).end()
      return
    }
    // Look up an exact route. Request strings never become filesystem paths.
    const path = req.url?.split('?')[0] ?? ''
    if (directory && path === '/servers') {
      void directory(req, res).catch(() => res.destroy())
      return
    }
    if (!Object.hasOwn(routes, path) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end()
      return
    }
    const asset = routes[path]
    const announce = operator && req.url === '/catalog.json' && req.method === 'GET' &&
      operator !== 'http://' + req.headers.host && localLobby(req) && localRead(req)
    const header = req.headers[preloadHeader]
    const rate = Number(header ?? 0)
    if (header !== undefined) {
      const pkg = path.startsWith('/files/') || (path.startsWith('/play/') && path.endsWith('/package.json'))
      if (!pkg || path !== req.url || req.method !== 'GET' || req.headers.range !== undefined ||
          (req.headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin' ||
          !validPreloadRate(rate) || header !== String(rate)) {
        res.writeHead(400, { 'Cache-Control': 'no-store' }).end()
        return
      }
      res.setHeader(preloadHeader, header)
    }
    const gzip = asset.gzip && acceptsGzip(req.headers['accept-encoding'])
    // Fetch counts decoded bytes. Offsets into a gzip stream are different.
    const seekable = !rate && path.startsWith('/files/') && !asset.gzip
    const range = seekable && req.method === 'GET' && req.headers.range && !req.headers['if-range']
      ? singleRange(req.headers.range, asset.bytes) : undefined
    if (range === null) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + asset.bytes, 'Cache-Control': 'no-store' }).end()
      return
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': asset.type.startsWith('text/') ? asset.type + '; charset=utf-8' : asset.type,
      'Content-Length': range ? range.end - range.start + 1 : gzip ? asset.stored : asset.bytes,
      ...(announce && { 'GameLobby-Operator': operator }),
      ...(index && (path === '/cores.json' || path.endsWith('/package.json')) && { 'GameLobby-Files': index }),
      ...(seekable && { 'Accept-Ranges': 'bytes' }),
      ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${asset.bytes}` }),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': policy(asset.hashes),
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': asset.immutable && !rate && !announce ? 'private, max-age=31536000, immutable' : 'no-store',
      'Vary': 'Accept-Encoding',
      ...(gzip && { 'Content-Encoding': 'gzip' })
    })
    if (req.method === 'HEAD') return res.end()
    const file = createReadStream(new URL(asset.file, root), range)
    const decode = asset.gzip && !gzip
    let result: Promise<void>
    if (rate) {
      const limit = pace(rate, res)
      result = decode ? pipeline(file, createGunzip(), limit, res) : pipeline(file, limit, res)
    } else result = decode ? pipeline(file, createGunzip(), res) : pipeline(file, res)
    void result.catch(() => res.destroy())
  }
}
