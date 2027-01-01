import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { digest } from '../../scripts/site.ts'
import { fileURL } from '../../shared/package.ts'

// Exercise the real storage module in two tabs sharing an origin. Await its
// transaction directly so that even a late deletion fails the test.
export async function overlappingReleases(browser, base) {
  const context = await browser.newContext()
  const gate = Promise.withResolvers()
  const before = JSON.stringify({ signal: { '': [[digest('one'), 3]] } })
  const after = JSON.stringify({ signal: { '': [[digest('two'), 3]] } })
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

// Only the lobby's package API runs. Use the same staged files as the party tests.
export async function cacheInventory(browser, base) {
  const context = await browser.newContext()
  const index = await (await fetch(base + 'files.json')).text()
  const library = JSON.parse(index)
  const requests = []
  async function tab(files = index) {
    const bundle = await build({
      entryPoints: ['web/packages.ts'], bundle: true, write: false, format: 'iife', globalName: 'packages',
      define: { __GAMELOBBY_FILES__: JSON.stringify(digest(files)) }
    })
    const page = await context.newPage()
    await page.route(base + 'fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(base + 'fixture')
    page.on('request', request => requests.push(new URL(request.url()).pathname))
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    return page
  }
  const list = page => page.evaluate(() => packages.packageInventory())
  const save = (page, game, map) => page.evaluate(([game, map]) =>
    packages.saveCore(game, new AbortController().signal, undefined, map), [game, map])
  const total = page => page.evaluate(async () => (await packages.packageStorage()).bytes)
  try {
    const first = await tab()
    await first.evaluate(async () => {
      await packages.download({ gameId: 'signal', mapId: 'relay' }, new AbortController().signal)
    })
    await save(first, 'signal', 'double')
    await save(first, 'orbit', 'relay')
    const held = await list(first)
    assert.ok(held.signal.used > 0)
    assert.deepEqual(held.signal.maps, ['relay', 'double'])
    assert.deepEqual(held.orbit.maps, ['relay'])
    assert.ok(await total(first) < held.signal.bytes + held.orbit.bytes)
    const other = await tab()
    requests.length = 0
    assert.deepEqual(await list(other), held)
    await other.evaluate(() => packages.removePackage('signal', 'relay'))
    assert.deepEqual((await list(first)).signal.maps, ['double'])
    await other.evaluate(() => packages.removePackage('signal'))
    assert.deepEqual(await list(first), { orbit: held.orbit })
    assert.deepEqual(requests, [], 'selective removal and inventory stay local')
    assert.equal(await total(first), held.orbit.bytes)

    const changed = structuredClone(library)
    changed.orbit.relay.push([digest('new'), 3])
    const next = await tab(JSON.stringify(changed))
    await next.route(base + 'files.json', route => route.abort(), { times: 1 })
    assert.deepEqual((await list(next)).orbit, { ...held.orbit, maps: [] }, 'unverified releases keep only byte counts')
    await next.route(base + 'files.json', route => route.fulfill({ json: changed }))
    requests.length = 0
    assert.deepEqual((await list(next)).orbit.maps, [], 'an added file invalidates the previously complete map')
    assert.deepEqual(requests, ['/files.json'])
    await next.evaluate(() => packages.clearPackageCache())

    // The writer is in another tab, outside the reach of a local AbortSignal.
    const path = new URL(fileURL(digest('relay data')), base).href
    for (const clear of [false, true]) {
      const gate = Promise.withResolvers()
      await first.route(path, async route => { await gate.promise; await route.continue() }, { times: 1 })
      const started = first.waitForRequest(path, { timeout: 5000 })
      const late = assert.rejects(save(first, 'signal', 'relay'), /Could not retain all files/)
      try {
        await started
        if (clear) await other.evaluate(() => packages.clearPackageCache())
        else await other.evaluate(() => packages.removePackage('signal', 'relay'))
      } finally { gate.resolve() }
      await late
      const kept = (await list(first)).signal
      if (clear) assert.equal(kept, undefined)
      else assert.deepEqual(kept.maps, [])
      assert.equal(await total(first), kept?.coreBytes ?? 0, 'late bytes do not reappear after removal')
    }

    // Simulate the old, game-only ownership list and a partial map.
    await save(first, 'signal', 'relay')
    await save(first, 'signal', 'double')
    await first.evaluate(groups => new Promise((resolve, reject) => {
      const request = indexedDB.open('gamelobby-packages-v2')
      request.onsuccess = () => {
        const tx = request.result.transaction('files', 'readwrite')
        const store = tx.objectStore('files')
        const hashes = Object.values(groups).flat().map(([hash]) => hash)
        store.put({ digest: 'previous', games: { signal: hashes } }, 'games')
        store.delete('installs')
        store.delete(groups.double[1])
        tx.oncomplete = () => { request.result.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }), library.signal)
    const migrated = await tab()
    const recovery = (await list(migrated)).signal
    assert.deepEqual(recovery.maps, ['relay'])
    assert.equal(recovery.mapBytes.double, library.signal.double[0][1])
    await migrated.evaluate(() => packages.removePackage('signal'))
    assert.equal(await total(migrated), 0)
    console.log('PASS  Local inventory, shared maps, a changed release and removal across tabs.')
  } finally {
    await context.close()
  }
}
