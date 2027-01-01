import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { digest } from '../../scripts/site.ts'

// Exercise the real storage module in two tabs sharing an origin. Await its
// transaction directly so that even a late deletion fails the test.
export async function overlappingReleases(browser, base) {
  const context = await browser.newContext()
  const gate = Promise.withResolvers()
  const before = JSON.stringify({ signal: [digest('one')] })
  const after = JSON.stringify({ signal: [digest('two')] })
  const file = { digest: digest('two'), bytes: 3 }

  async function tab(index) {
    const bundle = await build({
      entryPoints: ['web/storage.ts'], bundle: true, write: false, format: 'iife', globalName: 'storage',
      define: { __GAMELOBBY_FILES__: JSON.stringify(digest(index)) }
    })
    const page = await context.newPage()
    await page.route(base + 'fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(base + 'fixture')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    return page
  }

  const update = page => page.evaluate(() => storage.removeObsolete())
  const held = page => page.evaluate(async file => (await storage.inventory()).has(file), file)
  const send = (route, body) => route.fulfill({ contentType: 'application/json', body })
  try {
    const old = await tab(before)
    const next = await tab(after)
    let requests = 0
    await next.route(base + 'files.json', route => { requests++; return send(route, after) })
    await old.route(base + 'files.json', async route => { await gate.promise; await send(route, before) })
    const started = old.waitForRequest(base + 'files.json', { timeout: 5000 })
    const late = update(old)
    await started
    await update(next)
    await next.evaluate(file => storage.remember(file, new TextEncoder().encode('two').buffer), file)
    gate.resolve()
    await late
    assert.ok(await held(old), 'a delayed reply must leave a newer tab’s download alone')
    await update(next)
    assert.equal(requests, 1, 'a page with the current inventory needs no new request')

    // An old lobby can also receive a valid list from the wrong release.
    await old.unrouteAll({ behavior: 'wait' })
    await old.route(base + 'files.json', route => send(route, JSON.stringify({ signal: [digest('other')] })))
    await assert.rejects(update(old))
    assert.ok(await held(next))

    // Losing just the ownership list must not discard a reusable download.
    await old.route(base + 'files.json', route => route.abort(), { times: 1 })
    await assert.rejects(update(old))
    assert.ok(await held(next))
    await next.evaluate(() => storage.clearPackageCache())
    assert.equal(await held(old), false)
    await update(next)
    assert.equal(requests, 2, 'clearing files also clears the inventory')
    console.log('PASS  A delayed tab and a different release left the current download intact.',
      await next.evaluate(() => isSecureContext) ? 'Secure' : 'HTTP')
  } finally {
    gate.resolve()
    await context.close()
  }
}
