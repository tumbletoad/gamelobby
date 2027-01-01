import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { claimBuild } from '../../shared/build'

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
