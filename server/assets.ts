import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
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

export async function serveSite(root: URL, names: readonly string[] = []) {
  const routes: Record<string, Route> = JSON.parse(await readFile(new URL('routes.json', root), 'utf8'))
  return function serve(req: IncomingMessage, res: ServerResponse) {
    if (!allowedHost(req.headers.host, names)) {
      res.writeHead(421, { 'Cache-Control': 'no-store' }).end()
      return
    }
    // Look up an exact route. Request strings never become filesystem paths.
    const path = req.url?.split('?')[0] ?? ''
    if (!Object.hasOwn(routes, path) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end()
      return
    }
    const asset = routes[path]
    const gzip = asset.gzip && acceptsGzip(req.headers['accept-encoding'])
    res.writeHead(200, {
      'Content-Type': asset.type.startsWith('text/') ? asset.type + '; charset=utf-8' : asset.type,
      'Content-Length': gzip ? asset.stored : asset.bytes,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': policy(asset.hashes),
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': asset.immutable ? 'private, max-age=31536000, immutable' : 'no-store',
      'Vary': 'Accept-Encoding',
      ...(gzip && { 'Content-Encoding': 'gzip' })
    })
    if (req.method === 'HEAD') return res.end()
    const file = createReadStream(new URL(asset.file, root))
    const result = asset.gzip && !gzip ? pipeline(file, createGunzip(), res) : pipeline(file, res)
    void result.catch(() => res.destroy())
  }
}
