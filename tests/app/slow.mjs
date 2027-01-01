// Drives the loading screen with a clock of its own, so ten seconds take none.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { build } from 'esbuild'
import { engine, launch } from './browser.mjs'

const { outputFiles } = await build({ entryPoints: [join(import.meta.dirname, 'slow.ts')], bundle: true, write: false, outdir: 'out', format: 'iife', target: 'es2022',
  jsx: 'automatic', jsxImportSource: 'preact' })
const text = kind => outputFiles.find(file => file.path.endsWith(kind)).text
const shots = join(import.meta.dirname, '../../.audit', engine === 'chromium' ? 'app' : `app-${engine}`)
await mkdir(shots, { recursive: true })
const browser = await launch()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.install()
  await page.setContent('<div id="app"></div>')
  await page.addStyleTag({ content: text('.css') })
  await page.addScriptTag({ content: text('.js') })
  const show = patch => page.evaluate(patch => show(patch), patch)
  const wait = seconds => page.clock.runFor(seconds * 1000)
  const calm = 'This can take a while on some devices.', still = 'Still preparing the map'
  const says = async (step, note = '') => {
    // A state reaches the page after its next frame.
    await page.clock.runFor(100)
    assert.deepEqual([await page.locator('.loading > .step').textContent(), await page.locator('.loading > .calm').textContent()], [step, note])
  }
  const list = () => page.locator('.loading > :is(ul, .sides)').boundingBox()

  await says('Preparing the map')
  const place = await list()
  await wait(9.7)
  await says('Preparing the map')
  await wait(1)
  await says(still, calm)
  assert.deepEqual(await list(), place, 'nothing moves')
  for (const [size, width, height] of [['desktop', 1280, 800], ['zoomed', 640, 360], ['phone', 390, 844]]) {
    await page.setViewportSize({ width, height })
    const note = page.locator('.loading > .calm')
    await note.scrollIntoViewIfNeeded()
    assert.ok(await note.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().height < 30), 'one line at ' + size)
    await page.screenshot({ path: join(shots, `loading-slow-${size}.png`) })
  }
  await page.getByRole('button', { name: 'Leave' }).click({ trial: true })
  await page.getByRole('button', { name: 'End match' }).click({ trial: true })

  await show({ preparation: 0.42 })
  await says('Preparing the map, 42%')
  await wait(9)
  await show({ preparation: 0.43 })
  await wait(9)
  await says('Preparing the map, 43%')
  // News about others is not progress here.
  await show({ ready: ['p1'] })
  await wait(1)
  await says(still + ', 43%', calm)
  await show({ preparation: 0.5 })
  await says('Preparing the map, 50%')
  await wait(10)
  await says(still + ', 50%', calm)
  await show({ preparation: 1 })
  await says('Almost ready')
  await wait(10)
  await says(still, calm)
  await show({ ready: ['p0', 'p1'] })
  await says('Ready. Waiting for the others.')
  await wait(60)
  await says('Ready. Waiting for the others.')
  assert.deepEqual(await page.evaluate(() => heard), [`${still}. ${calm}`, 'Almost ready', `${still}. ${calm}`, 'Ready. Waiting for the others.'])

  // Another round starts afresh, also at the same percentage. Downloading has its own words, however long it takes.
  await show({ ready: [], round: 'second', preparation: 0.5 })
  await says('Preparing the map, 50%')
  await wait(10)
  await says(still + ', 50%', calm)
  await show({ round: 'third' })
  await says('Preparing the map, 50%')
  await show({ round: 'fourth', progress: 0.3, preparation: null, loading: { p2: { step: 'download', percent: 71 } } })
  await wait(30)
  await says('Downloading, 30%')
  assert.deepEqual(await page.locator('.loading li small').allTextContents(), ['Downloading 30%', 'Loading 71%', 'Loading', 'Loading'], 'one team after the other')
  await show({ progress: 1 })
  await wait(5)
  await show({ phase: 'lobby' })
  await wait(30)
  assert.equal(await page.locator('.loading').count(), 0)
  assert.deepEqual(errors, [])
  console.log('PASS  A slow start says so, once, and only while it lasts')
} finally {
  await browser.close()
}
