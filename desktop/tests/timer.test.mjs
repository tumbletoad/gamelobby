import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, lobbyProcess, packaged, root, until } from './app.mjs'

const wanted = !!process.env.GAMELOBBY_TIMER
const setup = { origin: 'https://relay.example', key: 'k'.repeat(43) }

for (const shared of [false, true]) test(`${wanted ? 'tells every server which timer to accept' : 'knows no timer unless a package has one'}${shared ? ', beside a relay' : ''}`, async t => {
  const data = await mkdtemp(join(process.env.GAMELOBBY_WORK ?? join(root, 'build/test'), 'data-'))
  if (shared) await writeFile(join(data, 'internet.json'), JSON.stringify(setup))
  const app = await launch({ data })
  t.after(() => app.stop())
  const { page } = await app.attach()
  const ask = () => page.evaluate(() => fetch('/timer').then(r => r.json(), () => null))
  const { timers, resources } = await ask()
  const file = join(resources, 'gamelobby-timer.exe')
  if (!wanted) {
    assert.deepEqual(timers, [])
    if (packaged) assert.equal(existsSync(file), false)
    return
  }
  const bytes = await readFile(file)
  const receipt = { type: 'timer-setup', size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex'),
    localKey: shared ? 'shared' : 'own' }
  // Nothing else, and no path in particular.
  assert.deepEqual(timers, [receipt])
  const first = lobbyProcess(app.pid)
  process.kill(first)
  await until('a new server', () => { const now = lobbyProcess(app.pid); return now && now !== first })
  assert.deepEqual((await until('its answer', ask)).timers, [receipt])
})
