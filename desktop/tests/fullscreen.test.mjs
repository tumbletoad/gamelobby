import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, until, windows } from './app.mjs'

// Elsewhere this would need a window on the user's screen.
test('a match takes the whole window', { skip: !windows }, async t => {
  const app = await launch()
  t.after(() => app.stop())
  const { page } = await app.attach()
  const F11 = 0x7a
  const full = () => page.evaluate(() => innerWidth === screen.width && innerHeight === screen.height)
  const before = await page.evaluate(() => [innerWidth, innerHeight])
  const play = (playing, fullscreen) => page.evaluate(args => gamelobby.setPlaying(...args), [playing, fullscreen])

  assert.equal(await full(), false)
  assert.equal(await app.photo('hidden.png'), false, 'the window was never shown')
  await app.reveal()

  await app.press(F11)
  await until('fullscreen', full)
  await app.press(F11)
  await until('a window', async () => !await full())
  await app.photo('lobby.png')
  await play(true, false)
  await app.photo('match-window.png')
  assert.equal(await full(), false)
  await play(true, true)
  await until('fullscreen', full)
  await app.photo('match-fullscreen.png')
  // The player leaves fullscreen during the match. The page repeating itself must not undo that.
  await app.press(F11)
  await until('a window', async () => !await full())
  await play(true, true)
  await page.waitForTimeout(300)
  assert.equal(await full(), false)
  await play(false, false)
  await play(true, true)
  await until('fullscreen', full)
  await play(false, true)
  await until('a window', async () => !await full())
  await app.photo('after.png')

  // Closing in fullscreen keeps the size the window had before.
  await play(true, true)
  await until('fullscreen', full)
  await app.quit()
  const { bounds } = JSON.parse(await readFile(join(app.data, 'window.json'), 'utf8'))
  assert.deepEqual([bounds.width, bounds.height], before)
})
