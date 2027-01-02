import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { digest } from '../../scripts/site.ts'
import { fileURL, preloadHeader } from '../../shared/package.ts'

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
    // The previous lobby opens version 1 and closes on versionchange. It
    // would prune an installation larger than its old 100 MB validation limit.
    await old.evaluate(file => new Promise((resolve, reject) => {
      const request = indexedDB.open('gamelobby-packages-v2', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('files')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => db.close()
        const tx = db.transaction('files', 'readwrite')
        tx.objectStore('files').put(new TextEncoder().encode('two').buffer, [file.digest, file.bytes])
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      }
    }), file)
    assert.equal(await next.evaluate(async file => new TextDecoder().decode(await storage.saved(file)), file),
      'two', 'upgrade in place without losing the previous download')
    await next.evaluate(() => storage.clearPackageCache())
    let requests = 0
    await next.route(base + 'files.json', route => { requests++; return send(route, after) })
    await old.route(base + 'files.json', async route => { await gate.promise; await send(route, before) })
    const started = old.waitForRequest(base + 'files.json', { timeout: 5000 })
    const late = update(old)
    await started
    await update(next)
    await next.evaluate(async file =>
      storage.remember(file, new TextEncoder().encode('two').buffer, await storage.beginWrite('signal')), file)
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

    // Two full records and a short tail. Inspect the other tab so the
    // writer's memory fallback cannot hide an incomplete disk transaction.
    const large = { ...file, bytes: 32 * 1024 * 1024 + 5 }
    const store = (abortAt, asset = large) => next.evaluate(async ({ abortAt, asset }) => {
      const bytes = new Uint8Array(asset.bytes)
      bytes[0] = 17
      bytes[bytes.length >> 1] = 23
      bytes[bytes.length - 1] = 41
      const writer = await storage.beginWrite('signal')
      await storage.claim(writer, [[asset]], new AbortController().signal)
      const put = IDBObjectStore.prototype.put
      let records = 0
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key)
        if (value instanceof ArrayBuffer && ++records === abortAt) this.transaction.abort()
        return request
      }
      try { await storage.remember(asset, bytes.buffer, writer) }
      finally { IDBObjectStore.prototype.put = put }
      return records
    }, { abortAt, asset })
    const probe = () => old.evaluate(async asset => {
      const data = await storage.saved(asset)
      if (!data) return
      const bytes = new Uint8Array(data)
      return [data.byteLength, bytes[0], bytes[bytes.length >> 1], bytes[bytes.length - 1]]
    }, large)
    assert.equal(await store(2), 2)
    assert.equal(await probe(), undefined)
    assert.equal(await old.evaluate(async () => (await storage.inventory()).bytes), 0)
    await next.evaluate(() => storage.clearPackageCache())
    assert.equal(await store(0), 3)
    assert.equal(await old.evaluate(() => new Promise(resolve => {
      const request = indexedDB.open('gamelobby-packages-v2', 1)
      request.onsuccess = () => { request.result.close(); resolve('opened') }
      request.onerror = () => resolve(request.error.name)
    })), 'VersionError', 'an old lobby must not be able to prune new downloads')
    assert.deepEqual(await probe(), [large.bytes, 17, 23, 41])
    assert.equal(await old.evaluate(async () => (await storage.inventory()).bytes), large.bytes)
    await next.evaluate(() => storage.removePackage('signal'))
    assert.equal(await probe(), undefined)
    assert.equal(await old.evaluate(async () => (await storage.inventory()).bytes), 0)
    console.log('PASS  A large file commits and disappears together, including its last partial block.')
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
  async function release(games) {
    const page = await tab(JSON.stringify(games))
    await page.route(base + 'files.json', route => route.fulfill({ json: games }))
    return page
  }
  const save = (page, game, map) => page.evaluate(([game, map]) =>
    packages.saveCore(game, new AbortController().signal, undefined, map), [game, map])
  const storage = page => page.evaluate(() => packages.packageStorage())
  const total = async page => (await storage(page)).bytes
  async function version(text, shared = false) {
    const groups = { '': [[digest('core'), 4]], relay: [[digest(text), text.length]] }
    if (shared) {
      groups.relay.push([digest('art'), 3])
      groups.bank = [[digest('bank'), 4], [digest('art'), 3]]
    }
    const page = await release({ signal: groups })
    const file = ([digest, bytes], index) => ({ path: index ? 'art' : '', digest, bytes })
    const headers = { 'GameLobby-Files': digest(JSON.stringify({ signal: groups })) }
    await page.route(base + 'cores.json', route => route.fulfill({ headers, json: { signal: groups[''].map(file) } }))
    for (const map of Object.keys(groups).filter(Boolean)) {
      await page.route(base + 'play/signal/' + map + '/package.json', route => route.fulfill({
        headers, json: { core: groups[''].map(file), map: groups[map].map(file) }
      }))
    }
    for (const body of ['core', text, 'bank', 'art']) {
      await page.route(new URL(fileURL(digest(body)), base).href, route => route.fulfill({ body }))
    }
    return page
  }
  const missing = page => page.evaluate(async () =>
    (await packages.packageStorage({ gameId: 'signal', mapId: 'relay' })).remaining)
  try {
    // Relay drops its art. Bank can keep it only if the player saved Bank too.
    for (const saved of [false, true]) {
      const old = await version('relay', true)
      await save(old, 'signal', 'relay')
      if (saved) await save(old, 'signal', 'bank')
      const next = await release({ signal: {
        '': [[digest('core'), 4]], relay: [[digest('relay'), 5]], bank: [[digest('bank'), 4], [digest('art'), 3]]
      } })
      const { signal } = await list(next)
      assert.deepEqual(signal.maps, saved ? ['relay', 'bank'] : ['relay'])
      assert.equal(signal.bytes, saved ? 16 : 9)
      assert.equal(await total(next), signal.bytes, 'an unsaved map cannot retain superseded files')
      await next.evaluate(() => packages.removePackage('signal'))
      assert.equal(await total(next), 0)
      await next.evaluate(() => packages.clearPackageCache())
      await old.close()
      await next.close()
    }
    // Bank reuses the old Relay script while the new index is unavailable.
    // Migration can release the disk copy without breaking this tab's Bank.
    const previous = await version('bank')
    await save(previous, 'signal', 'relay')
    await list(previous)
    const replacement = await version('now', true)
    await replacement.route(base + 'files.json', route => route.abort(), { times: 1 })
    await save(replacement, 'signal', 'bank')
    assert.deepEqual((await list(replacement)).signal.maps, ['bank'])
    assert.equal(await total(previous), 4, 'only the durable core survives migration on disk')
    await replacement.evaluate(() => packages.clearPackageCache())
    await replacement.close()
    await previous.close()

    // Keep the page, then let its descriptor requests reach the other build.
    for (const map of ['relay', undefined]) {
      const page = await version('before')
      await save(page, 'signal', 'relay')
      const original = await list(page)
      await page.unroute(base + 'play/signal/relay/package.json')
      await page.unroute(base + 'cores.json')
      await page.unroute(base + 'files.json')
      requests.length = 0
      await assert.rejects(save(page, 'signal', map), /Game files changed/)
      assert.deepEqual(requests, [map ? '/play/signal/relay/package.json' : '/cores.json'])
      if (map) {
        await page.route(base + 'play/signal/relay/package.json', async route => {
          const response = await route.fetch()
          await route.fulfill({ json: await response.json() }) // An older host sends no release header.
        })
        await assert.rejects(page.evaluate(() =>
          packages.download({ gameId: 'signal', mapId: 'relay' }, new AbortController().signal)), /Game files changed/)
      }
      assert.deepEqual(await list(page), original)
      assert.equal(await total(page), 10)
      await page.evaluate(() => packages.removePackage('signal'))
      assert.equal(await total(page), 0, 'a host restart cannot strand the previous selection')
      await page.evaluate(() => packages.clearPackageCache())
      await page.close()
    }
    for (const delayed of ['descriptor', 'asset', 'rollback', 'index unavailable']) {
      const old = await version('before')
      const next = await version('now')
      if (delayed === 'index unavailable') {
        await old.route(base + 'files.json', route => route.abort())
        await save(old, 'signal', 'relay')
        await list(next)
      } else {
        await list(old)
        if (delayed !== 'asset') await save(old, 'signal', 'relay')
        const path = delayed !== 'asset' ? base + 'play/signal/relay/package.json'
          : new URL(fileURL(digest('before')), base).href
        const gate = Promise.withResolvers()
        await old.route(path, async route => { await gate.promise; await route.fallback() }, { times: 1 })
        const started = old.waitForRequest(path, { timeout: 5000 })
        const pending = Promise.allSettled([save(old, 'signal', 'relay')])
        try {
          await started
          await old.route(base + 'files.json', route => route.abort())
          await list(next)
          if (delayed === 'rollback') {
            const restored = await version('before')
            assert.deepEqual((await list(restored)).signal.maps, [])
            assert.equal(await missing(restored), 6)
            await restored.close()
          }
        } finally { gate.resolve() }
        assert.equal((await pending)[0].status, 'rejected', delayed)
      }
      assert.deepEqual((await list(next)).signal.maps, [], delayed)
      assert.equal(await missing(next), 3)
      await next.evaluate(() => packages.removePackage('signal'))
      assert.equal(await total(next), 0, delayed)
      await next.evaluate(() => packages.clearPackageCache())
      await old.close()
      await next.close()
    }
    const before = await version('before')
    const after = await version('now')
    await before.route(base + 'files.json', route => route.abort())
    await after.route(base + 'files.json', route => route.abort())
    await save(before, 'signal', 'relay')
    await save(after, 'signal', 'relay')
    assert.equal(await missing(before), 0)
    assert.equal(await missing(after), 0)
    assert.deepEqual((await list(before)).signal.maps, ['relay'])
    assert.equal(await total(before), 10, 'another unverified release cannot overwrite persistent files')
    assert.equal(await total(after), 13)
    assert.deepEqual((await list(after)).signal, {
      bytes: 13, coreBytes: 4, core: true, mapBytes: { relay: 9 }, maps: ['relay']
    }, 'count both versions of Relay but only one shared core')
    await after.evaluate(() => packages.removePackage('signal'))
    assert.equal(await total(after), 0)
    assert.equal(await total(before), 0)
    await before.evaluate(() => packages.clearPackageCache())
    await before.close()
    await after.close()
    // Older builds could save a descriptor without recording any index.
    const unknown = await version('before')
    await save(unknown, 'signal', 'relay')
    await list(unknown)
    await unknown.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('gamelobby-packages-v2')
      request.onsuccess = () => {
        const tx = request.result.transaction('files', 'readwrite')
        tx.objectStore('files').delete('games')
        tx.oncomplete = () => { request.result.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }))
    const offline = await version('now')
    await offline.route(base + 'files.json', route => route.abort())
    await save(offline, 'signal', 'relay')
    await offline.evaluate(() => packages.removePackage('signal'))
    assert.equal(await total(offline), 0, 'an unversioned installation keeps its owner until removal')
    await offline.evaluate(() => packages.clearPackageCache())
    await offline.close()
    await unknown.close()
    const racing = await version('race')
    await list(racing)
    await racing.evaluate(async () => {
      // Start a launch in the removal transaction before its completion callback.
      const get = IDBObjectStore.prototype.getAllKeys
      let launching
      IDBObjectStore.prototype.getAllKeys = function (...args) {
        if (this.transaction.mode === 'readwrite') {
          IDBObjectStore.prototype.getAllKeys = get
          launching = packages.download({ gameId: 'signal', mapId: 'relay' }, new AbortController().signal)
        }
        return get.apply(this, args)
      }
      await packages.removePackage('signal')
      if (!launching) throw new Error('Did not overlap removal')
      await launching
    })
    assert.deepEqual(await list(racing), {})
    assert.equal(await total(racing), 0, 'a refused claim cannot leave late writes')
    await racing.evaluate(() => packages.clearPackageCache())
    await racing.close()
    const first = await tab()
    await save(first, 'signal')
    await first.evaluate(async () => {
      await packages.download({ gameId: 'signal', mapId: 'relay' }, new AbortController().signal)
    })
    await save(first, 'signal', 'double')
    await save(first, 'orbit', 'relay')
    const held = await list(first)
    assert.equal(held.signal.used, undefined)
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
    assert.deepEqual((await list(next)).orbit, { ...held.orbit, core: false, maps: [] }, 'unverified releases keep only byte counts')
    await next.route(base + 'files.json', route => route.fulfill({ json: changed }))
    requests.length = 0
    assert.deepEqual((await list(next)).orbit.maps, [], 'an added file invalidates the previously complete map')
    assert.deepEqual(requests, ['/files.json'])
    await next.evaluate(() => packages.clearPackageCache())

    // The owner fits on disk but two assets only fit in the writer's memory.
    // Orbit also needs the Relay asset. Only Signal needs its own core sidecar.
    const quota = await tab()
    const [unique, shared] = [library.signal[''][1], library.signal.relay[1]]
    await quota.evaluate(hashes => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, key) {
        if (value instanceof ArrayBuffer && hashes.includes(key[0])) return this.transaction.abort()
        return put.call(this, value, key)
      }
    }, [unique[0], shared[0]])
    for (const read of ['total', 'inventory', 'remove']) {
      await save(quota, 'signal', 'relay')
      await save(quota, 'orbit', 'relay')
      assert.equal(await total(quota) - await total(other), unique[1] + shared[1])
      await other.evaluate(() => packages.removePackage('signal'))
      if (read === 'total') {
        const { bytes, persistent } = await storage(quota)
        assert.equal(bytes, held.orbit.bytes)
        assert.equal(persistent, false, 'Orbit still needs its memory-only Relay asset')
      }
      if (read === 'inventory') assert.deepEqual(await list(quota), { orbit: held.orbit })
      if (read === 'remove') await quota.evaluate(() => packages.removePackage('signal'))
      requests.length = 0
      await save(quota, 'signal', 'relay')
      assert.deepEqual(requests.filter(path => path.startsWith('/files/')), [fileURL(unique[0])],
        read + ' must release the orphan and retain the shared asset')
      await other.evaluate(() => packages.clearPackageCache())
      assert.equal(await total(quota), 0, 'a successful read observes a remote clear')
    }
    // Saving Double after an ownership write failed must not register the
    // local Relay selection on disk, even when Orbit later supplies its files.
    await list(quota)
    await quota.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, key) {
        if (key !== 'installs') return put.call(this, value, key)
        IDBObjectStore.prototype.put = put
        this.transaction.abort()
      }
    })
    await save(quota, 'signal', 'relay')
    await save(quota, 'signal', 'double')
    await save(other, 'orbit', 'relay')
    assert.equal((await list(other)).signal.mapBytes.relay, undefined)
    assert.deepEqual((await list(quota)).signal.maps.sort(), ['double', 'relay'])
    await quota.evaluate(() => packages.removePackage('orbit'))
    assert.deepEqual((await list(quota)).signal.maps.sort(), ['double', 'relay'])
    await quota.close()
    await other.evaluate(() => packages.removePackage('signal'))
    assert.equal(await total(other), 0, 'a closed tab cannot leave unowned Relay files on disk')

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

    // The other tab can also remove the selection before its first asset.
    for (const action of ['map', 'game', 'core', 'clear', 'unrelated']) {
      const core = action === 'core'
      const descriptor = base + (core ? 'cores.json' : 'play/signal/relay/package.json')
      const gate = Promise.withResolvers()
      await first.route(descriptor, async route => { await gate.promise; await route.continue() }, { times: 1 })
      const started = first.waitForRequest(descriptor, { timeout: 5000 })
      const pending = Promise.allSettled([save(first, 'signal', core ? undefined : 'relay')])
      try {
        await started
        if (action === 'clear') await other.evaluate(() => packages.clearPackageCache())
        else if (action === 'unrelated') await other.evaluate(() => packages.removePackage('signal', 'double'))
        else if (action === 'map') await other.evaluate(() => packages.removePackage('signal', 'relay'))
        else await other.evaluate(() => packages.removePackage('signal'))
      } finally { gate.resolve() }
      const [result] = await pending
      if (action === 'unrelated') {
        assert.equal(result.status, 'fulfilled')
        assert.deepEqual((await list(first)).signal.maps, ['relay'])
      } else {
        assert.equal(result.status, 'rejected')
        assert.match(result.reason.message, /Download removed/)
        assert.equal(await total(first), 0)
        assert.deepEqual(await list(first), {})
      }
      await other.evaluate(() => packages.clearPackageCache())
    }

    // Simulate the old, game-only ownership list and a partial map.
    await save(first, 'signal', 'relay')
    await save(first, 'signal', 'double')
    await save(first, 'orbit', 'relay')
    const makeLegacy = () => first.evaluate(library => new Promise((resolve, reject) => {
      const request = indexedDB.open('gamelobby-packages-v2')
      request.onsuccess = () => {
        const tx = request.result.transaction('files', 'readwrite')
        const store = tx.objectStore('files')
        const games = Object.fromEntries(Object.entries(library).map(([id, groups]) =>
          [id, Object.values(groups).flat().map(([hash]) => hash)]))
        store.put({ digest: 'previous', games }, 'games')
        store.delete('installs')
        store.delete(library.signal.double[1])
        tx.oncomplete = () => { request.result.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }), library)
    await makeLegacy()
    await first.route(base + 'files.json', route => route.abort())
    await save(first, 'signal', 'relay')
    await assert.rejects(first.evaluate(() => packages.removePackage('signal', 'relay')), /Package index unavailable/)
    await first.evaluate(() => packages.removePackage('signal'))
    await first.unroute(base + 'files.json')
    assert.equal((await list(first)).signal, undefined, 'legacy removal survives the return of the index')
    await save(first, 'signal', 'relay')
    await makeLegacy()
    const subset = { signal: structuredClone(library.signal) }
    subset.signal.unplayed = [[digest('elsewhere'), 9], library.signal.relay[1]]
    const migrated = await release(subset)
    const recovery = (await list(migrated)).signal
    assert.equal(recovery.mapBytes.unplayed, undefined, 'a shared sidecar does not select another map')
    assert.deepEqual(recovery.maps, ['relay'])
    assert.equal(recovery.mapBytes.double, library.signal.double[0][1])
    await migrated.evaluate(() => packages.removePackage('signal'))
    // Both games used the same Double script. It must survive until the
    // other game returns and we find out whether it still needs that script.
    const pendingBytes = held.orbit.bytes + library.signal.double[0][1]
    assert.equal(await total(migrated), pendingBytes)
    const updated = structuredClone(subset)
    delete updated.signal.double
    const interim = await release(updated)
    assert.deepEqual(await list(interim), {})
    assert.equal(await total(interim), pendingBytes)
    const returned = structuredClone(library)
    delete returned.signal.double
    delete returned.orbit.double
    const latest = await release(returned)
    assert.deepEqual((await list(latest)).orbit, held.orbit, 'the absent legacy game keeps its shared files')
    assert.equal(await total(latest), held.orbit.bytes, 'the old script has no remaining owner')
    await first.evaluate(() => packages.clearPackageCache())

    const blocked = await tab()
    await blocked.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction
      IDBDatabase.prototype.transaction = function (...args) {
        if (args[1] === 'readwrite') throw new DOMException('Rejected write', 'QuotaExceededError')
        return transaction.apply(this, args)
      }
    })
    await save(blocked, 'signal', 'relay')
    assert.deepEqual((await list(blocked)).signal.maps, ['relay'])
    await blocked.evaluate(() => packages.removePackage('signal', 'relay'))
    assert.equal(await total(blocked), held.signal.coreBytes)
    await blocked.evaluate(() => packages.removePackage('signal'))
    assert.equal(await total(blocked), 0)
    await save(first, 'signal')
    await save(blocked, 'signal', 'relay')
    assert.equal((await storage(blocked)).persistent, false)
    await blocked.evaluate(() => packages.removePackage('signal', 'relay'))
    const coreOnly = await storage(blocked)
    assert.equal(coreOnly.bytes, held.signal.coreBytes)
    assert.equal(coreOnly.persistent, true, 'the remaining core is on disk despite its protective copy')
    await first.evaluate(() => packages.removePackage('signal'))
    const localCore = await storage(blocked)
    assert.equal(localCore.bytes, held.signal.coreBytes)
    assert.equal(localCore.persistent, false, 'the protective copy survives removal in another tab')
    await blocked.evaluate(() => packages.removePackage('signal'))
    await save(blocked, 'signal', 'relay')
    await blocked.evaluate(async () => {
      // Finish another memory-only save before the removal callback runs.
      const get = IDBObjectStore.prototype.getAllKeys
      let saving
      IDBObjectStore.prototype.getAllKeys = function (...args) {
        IDBObjectStore.prototype.getAllKeys = get
        Object.defineProperty(this.transaction, 'oncomplete', {
          set(done) {
            this.addEventListener('complete', () => {
              saving = packages.saveCore('orbit', new AbortController().signal, undefined, 'relay')
              saving.then(done, done)
            })
          }
        })
        return get.apply(this, args)
      }
      await packages.removePackage('signal')
      if (!saving) throw new Error('Did not overlap removal')
      await saving
    })
    assert.deepEqual(await list(blocked), { orbit: held.orbit }, 'a concurrent save keeps its shared files and owner')
    assert.equal(await total(blocked), held.orbit.bytes)
    await blocked.evaluate(() => packages.removePackage('orbit'))
    assert.equal(await total(blocked), 0)
    await save(first, 'orbit', 'relay')
    await save(blocked, 'signal', 'relay')
    await first.evaluate(() => packages.removePackage('orbit'))
    assert.equal(await total(first), 0)
    assert.deepEqual((await list(blocked)).signal.maps, ['relay'], 'the fallback retained its cache hits')
    await save(first, 'orbit', 'relay')
    await blocked.evaluate(() => packages.removePackage('signal'))
    const durable = await storage(blocked)
    assert.equal(durable.persistent, true, 'Orbit now has every shared file on disk')
    assert.equal(durable.bytes, held.orbit.bytes)
    assert.deepEqual(await list(blocked), { orbit: held.orbit })
    await assert.rejects(blocked.evaluate(() => packages.removePackage('orbit')), /Rejected write/)
    await assert.rejects(blocked.evaluate(() => packages.clearPackageCache()), /Rejected write/)
    assert.deepEqual((await list(first)).orbit, held.orbit)
    // At quota, deletes may still work while even a small metadata put fails.
    await other.evaluate(() => {
      IDBObjectStore.prototype.put = function () { queueMicrotask(() => this.transaction.abort()) }
    })
    await assert.rejects(other.evaluate(() => packages.removePackage('orbit')))
    assert.deepEqual((await list(first)).orbit, held.orbit)
    await other.evaluate(() => packages.clearPackageCache())
    assert.equal(await total(first), 0)
    console.log('PASS  Inventory, release races, rollback, legacy files, read-only storage and removal across tabs.')

    // Hold the first background file. Launching the same map must be able to
    // finish before that request gets an answer, even on a cold browser.
    const playing = await tab()
    const choice = { gameId: 'signal', mapId: 'relay' }
    const files = base + 'files/*'
    let heldFile
    await playing.route(files, route => {
      if (route.request().headers()[preloadHeader]) heldFile = route
      else return route.continue()
    })
    const [started] = await Promise.all([
      playing.waitForRequest(request => request.url().startsWith(base + 'files/') &&
        request.headers()[preloadHeader] === '2048', { timeout: 10000 }),
      playing.evaluate(choice => {
        window.background = packages.preload(choice, 2048, AbortSignal.timeout(15000))
          .then(() => 'completed', error => error.name)
      }, choice)
    ])
    const [foreground, scripts] = await Promise.all([
      playing.waitForRequest(request => request.url() === started.url() &&
        !request.headers()[preloadHeader], { timeout: 10000 }),
      playing.evaluate(async choice =>
        (await packages.download(choice, AbortSignal.timeout(10000))).scripts.length, choice)
    ])
    assert.equal(foreground.method(), 'GET')
    assert.equal(scripts, 2)
    assert.equal(await playing.evaluate(() => window.background), 'AbortError')
    await heldFile.abort()
    await playing.close()
    assert.equal(await missing(await tab()), 0)

    // Now let a paced transfer finish and check its contents from a new tab.
    await first.evaluate(() => packages.clearPackageCache())
    const nextMap = await tab()
    const rates = []
    nextMap.on('request', request => rates.push(request.headers()[preloadHeader]))
    const fractions = await nextMap.evaluate(async choice => {
      const progress = []
      await packages.preload(choice, 2048, AbortSignal.timeout(10000), fraction => progress.push(fraction))
      return progress
    }, choice)
    assert.ok(rates.length > 1 && rates.every(rate => rate === '2048'))
    assert.equal(fractions.at(-1), 1)
    assert.deepEqual(fractions, [...fractions].sort((a, b) => a - b))
    await nextMap.close()
    assert.equal(await missing(await tab()), 0)
    console.log('PASS  Launch preempts a stalled preload. Completed preloads survive closing the tab.')
  } finally {
    await context.close()
  }
}
