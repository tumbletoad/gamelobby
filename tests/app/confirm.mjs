// Presses that end late, elsewhere or twice. A question may act only when the player answered it.
import { build } from 'esbuild'
import { join } from 'node:path'
import { launch } from './browser.mjs'
const { outputFiles } = await build({ stdin: { contents: `
  import { render, h } from 'preact'; import { Confirm } from './web/ui/confirm'
  window.done = []
  render(h('div', { style: 'display:flex;gap:4px' }, h('p', { id: 'title' }, 'Title'), h(Confirm, { ask: 'End for everyone, really?', onConfirm: () => done.push('END') }, 'End'),
    h('button', { id: 'next', onClick: () => done.push('next') }, 'Next')), document.querySelector('main'))`,
  resolveDir: join(import.meta.dirname, '../..'), loader: 'tsx' }, bundle: true, write: false, jsx: 'automatic', jsxImportSource: 'preact' })
const browser = await launch(), wait = ms => new Promise(done => setTimeout(done, ms))
const over = async (page, what) => { const b = await page.locator(what).boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2) }
const END = 'button >> nth=0', state = page => page.evaluate(() => done.join() + ' | ' + document.querySelector('button').textContent)
const ask = page => page.locator(END).click()
const cases = {
  'confirm': [async p => { await ask(p); await wait(100); await ask(p) }, 'END | End'],
  'one more press asks again': [async p => { for (let i = 0; i < 3; i++) { await ask(p); await wait(150) } }, 'END | End for everyone, really?'],
  'own press past expiry': [async p => { await ask(p); await wait(2800); await p.mouse.down(); await wait(1700); await p.mouse.up(); await wait(300) }, 'END | End'],
  'neighbour past expiry': [async p => { await ask(p); await over(p, '#next'); await wait(2800); await p.mouse.down(); await wait(2800); await p.mouse.up(); await wait(300) }, 'next | End'],
  'space past expiry': [async p => { await ask(p); await p.locator(END).focus(); await wait(2800); await p.keyboard.down('Space'); await wait(1700); await p.keyboard.up('Space'); await wait(300) }, 'END | End'],
  'space past expiry, repeating': [async p => { await ask(p); await p.locator(END).focus(); await wait(2800); for (let i = 0; i < 18; i++) { await p.keyboard.down('Space'); await wait(90) } await p.keyboard.up('Space'); await wait(300) }, 'END | End'],
  'repeating space on a first press': [async p => { await p.locator(END).focus(); for (let i = 0; i < 5; i++) await p.keyboard.down('Space'); await p.keyboard.up('Space'); await wait(200) }, ' | End for everyone, really?'],
  'drag into frame': [async p => { await ask(p); await p.mouse.down(); await over(p, 'iframe'); await p.mouse.up(); await wait(9300) }, ' | End'],
  'drag into frame, then a late click': [async p => { await ask(p); await p.mouse.down(); await over(p, 'iframe'); await p.mouse.up(); await wait(4200); await ask(p); await wait(300) }, ' | End'],
  'drag into frame, then late Enter': [async p => { await ask(p); await p.mouse.down(); await over(p, 'iframe'); await p.mouse.up(); await wait(4200); await p.locator(END).press('Enter'); await wait(300) }, ' | *'],
  'space then tab': [async p => { await ask(p); await p.locator(END).focus(); await p.keyboard.down('Space'); await p.keyboard.press('Tab'); await p.keyboard.up('Space'); await wait(300); await ask(p); await wait(100) }, ' | *'],
  'title then neighbour': [async p => { await ask(p); await over(p, '#title'); await p.mouse.down(); await p.mouse.up(); await over(p, '#next'); await p.mouse.down(); await wait(250); await p.mouse.up(); await wait(300) }, 'next | End'],
  'title then own': [async p => { await ask(p); await p.locator('#title').click(); await ask(p); await wait(300) }, ' | *'],
  'escape during space': [async p => { await ask(p); await p.locator(END).focus(); await p.keyboard.down('Space'); await p.keyboard.press('Escape'); await p.keyboard.up('Space'); await wait(300) }, ' | End'],
  'escape': [async p => { await ask(p); await p.keyboard.press('Escape'); await wait(50) }, ' | End'],
  'double click': [async p => { await p.locator(END).dblclick(); await wait(200) }, ' | End for everyone, really?'],
  'held enter': [async p => { await p.locator(END).focus(); for (let i = 0; i < 5; i++) await p.keyboard.down('Enter'); await p.keyboard.up('Enter') }, ' | End for everyone, really?'],
  'rest': [async p => { await ask(p); await wait(4300) }, ' | End'],
  'two quick taps': [async p => { await p.locator(END).tap(); await p.locator(END).tap(); await wait(200) }, ' | End for everyone, really?', true],
  'quick taps, then a click without a pointer': [async p => { await p.locator(END).tap(); await p.locator(END).tap(); await wait(700); await p.evaluate(() => document.querySelector('button').click()) }, 'END | End', true],
  'two quick taps elsewhere': [async p => { await p.locator(END).tap(); await p.locator('#title').tap(); await p.locator('#title').tap(); await wait(400) }, ' | End', true],
  'touch past expiry on a neighbour': [async p => { await p.locator(END).tap(); await wait(3900); await p.locator('#next').tap(); await wait(400) }, 'next | End', true],
  'two calm taps': [async p => { await p.locator(END).tap(); await wait(700); await p.locator(END).tap(); await wait(200) }, 'END | End', true]
}
let bad = 0
async function run([name, [act, wanted, touch]]) {
  const context = await browser.newContext({ hasTouch: !!touch, viewport: { width: 700, height: 300 } }), page = await context.newPage()
  await page.setContent('<main></main><iframe srcdoc="<p>game" style="width:600px;height:150px"></iframe>'); await page.addScriptTag({ content: outputFiles[0].text })
  const got = await act(page).then(() => state(page), e => 'ERROR ' + e.message.split('\n')[0]); await context.close()
  const ok = wanted.endsWith('*') ? got.startsWith(wanted.slice(0, -1)) : got === wanted; if (!ok) bad++
  console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : `got "${got}" wanted "${wanted}"`)
}
const queue = Object.entries(cases)
await Promise.all(Array.from({ length: 4 }, async () => { for (let next; next = queue.shift();) await run(next) }))
await browser.close(); process.exitCode = bad ? 1 : 0
