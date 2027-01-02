import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { claimBuild } from '../../shared/build'

test('closing a test host releases its build even when called twice', async t => {
  const { host } = await import(new URL('../host.mjs', import.meta.url).href)
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'lobby-test-host-'))
  t.after(async () => {
    if (dirname(await realpath(temp)) === parent) await rm(temp, { recursive: true, force: true })
  })
  const dist = join(temp, 'dist')
  const audit = join(temp, '.audit')
  await mkdir(dist)
  await mkdir(audit)
  const build = new URL('../../shared/build.ts', import.meta.url)
  await writeFile(join(dist, 'server.mjs'), `
    import { claimBuild } from ${JSON.stringify(build.href)}
    claimBuild(import.meta.dirname, 'host')
    console.log('GameLobby http://127.0.0.1:1234/')
    setInterval(() => {}, 60_000)
  `)
  const service = await host(dist)
  try {
    assert.throws(() => claimBuild(dist, 'build'), /Stop the running/)
  } finally { await Promise.all([service.close(), service.close()]) }
  // Inspect the directory before claimBuild has a chance to clear a stale record.
  assert.deepEqual(await readdir(audit), [])
})

test('two hosts may share a build, but publishing cannot replace their files', async t => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'lobby-build-'))
  t.after(async () => {
    if (dirname(await realpath(temp)) === parent) await rm(temp, { recursive: true, force: true })
  })
  const dist = join(temp, 'dist')
  const audit = join(temp, '.audit')
  assert.equal(claimBuild(dist, 'host'), undefined, 'Standalone copies can run read-only')
  await mkdir(audit)
  const first = claimBuild(dist, 'host')!
  const second = claimBuild(dist, 'host')!
  try {
    assert.throws(() => claimBuild(dist, 'build'), error => {
      assert.match(String(error), /Stop the running/)
      assert.ok(String(error).includes('process ' + process.pid + ' and .audit/gamelobby-host-' + process.pid + '-'))
      return true
    })
    first()
    assert.throws(() => claimBuild(dist, 'build'), /Stop the running/)
  } finally { first(); second() }
  // An abruptly closed test host may have left its record behind.
  await writeFile(join(audit, 'gamelobby-host-99999999-' + randomUUID() + '.lock'), '')
  const published = claimBuild(dist, 'build')!
  try {
    assert.throws(() => claimBuild(dist, 'host'), /being published/)
    assert.throws(() => claimBuild(dist, 'build'), /being published/)
  } finally { published() }
  assert.deepEqual(await readdir(audit), [])
})
