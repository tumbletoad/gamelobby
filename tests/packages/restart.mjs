import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serveSite } from '../../server/assets.ts'
import { stage } from '../../scripts/stage.ts'
import { digest } from '../../scripts/site.ts'
import { fileURL } from '../../shared/package.ts'
import { makeFixture } from './fixture.ts'

// One real TCP interruption per representation. The ordinary site handler
// answers every later request, including the browser's own Range header.
export async function restart(temp, engine, options) {
  const out = join(temp, 'restart-site')
  const fixture = await makeFixture(join(temp, 'restart-game'))
  const media = join(fixture.root, 'dist/core/media')
  const plain = randomBytes(512 * 1024)
  const compressible = Buffer.concat([plain, Buffer.alloc(plain.length)])
  await writeFile(join(media, 'plain.bin'), plain)
  await writeFile(join(media, 'compressible.bin'), compressible)
  await stage(out, [fixture])
  const routes = JSON.parse(await readFile(join(out, 'routes.json')))
  const paths = [plain, compressible].map(bytes => fileURL(digest(bytes)))
  const targets = new Map()
  for (const [i, path] of paths.entries()) {
    const route = routes[path]
    assert.equal(route.gzip, i === 1)
    targets.set(path, { bytes: await readFile(join(out, route.file)), gzip: route.gzip, attempts: [] })
  }
  const serve = await serveSite(pathToFileURL(out + '/'))
  const server = createServer((req, res) => {
    const target = targets.get(req.url)
    if (target) {
      target.attempts.push(req.headers.range)
      if (target.attempts.length === 1) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': target.bytes.length,
          ...(target.gzip ? { 'Content-Encoding': 'gzip' } : { 'Accept-Ranges': 'bytes' })
        })
        res.write(target.bytes.subarray(0, 256 * 1024), () => setTimeout(() => res.destroy(), 100))
        return
      }
    }
    serve(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    // Use an empty, disposable profile. A new process must see the earlier download.
    for (const first of [true, false]) {
      const session = await engine.launchPersistentContext(join(temp, 'profile'), options)
      try {
        const page = session.pages()[0] ?? await session.newPage()
        page.setDefaultTimeout(15_000)
        await page.goto('http://127.0.0.1:' + server.address().port)
        await page.getByRole('button', { name: 'Settings' }).click()
        await page.getByRole('button', { name: 'Downloads' }).click()
        if (first) await page.getByRole('button', { name: 'Download Signal' }).click()
        const panel = page.getByRole('region', { name: 'Downloads' })
        try { await panel.getByText('Downloaded', { exact: true }).waitFor() }
        catch (error) {
          console.error(first ? 'Initial download' : 'Restart', await panel.innerText(), paths.map(p => targets.get(p).attempts))
          throw error
        }
      } finally { await session.close() }
    }
    const [range, full] = paths.map(p => targets.get(p).attempts)
    assert.equal(range.length, 2)
    assert.equal(range[0], undefined)
    const offset = Number(/^bytes=(\d+)-$/.exec(range[1])?.[1])
    assert.ok(offset > 0 && offset <= 256 * 1024, 'Resume from a byte the browser received')
    assert.deepEqual(full, [undefined, undefined], 'A gzip response must restart at its beginning')
    console.log('PASS  Resumed at byte', offset, 'and restarted gzip. Both survived a browser restart.')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
