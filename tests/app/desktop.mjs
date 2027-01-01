// Two copies of the desktop app play a match through the real lobby, server and sandbox.
// Nothing appears on screen and everything listens on 127.0.0.1.
// node --import tsx tests/app/desktop.mjs [--dist=folder], where the folder holds a staged build with real games
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { stage as stageLobby } from '../../scripts/stage.ts'
import { stage as stageApp } from '../../desktop/scripts/build.mjs'
import { makeFixture } from '../packages/fixture.ts'

const given = process.argv.find(arg => arg.startsWith('--dist='))?.slice(7)
const { createRequire } = await import('node:module')
const electron = createRequire(resolve('desktop/package.json'))('electron')
await mkdir('.audit/desktop', { recursive: true })
const out = await mkdtemp('.audit/desktop-check-')
await mkdir(join(out, 'shots'))
process.env.GAMELOBBY_WORK = resolve(out)
if (!given) await stageLobby(join(out, 'dist'), await Promise.all(['signal', 'orbit'].map(id => makeFixture(join(out, 'games', id), id))))
await stageApp(given ?? join(out, 'dist'), join(out, 'app'))
process.env.GAMELOBBY_COMMAND = JSON.stringify([electron, resolve(out, 'app')])
const { launch, shot: photoPath } = await import('../../desktop/tests/app.mjs')

const button = (page, name) => page.getByRole('button', { name, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
/** Only for people to look at. A window that was never shown sometimes paints nothing, which says nothing about the app. */
const shot = (page, name) => page.screenshot({ path: `.audit/desktop/${name}.png`, timeout: 5000 })
  .catch(error => { if (error.name !== 'TimeoutError') throw error; console.log('SKIP  no picture of', name) })
/** A hidden fullscreen window paints no frames for the debugger, so ask Windows for the picture. */
const photo = async (app, name) => await app.photo(name + '.png') && copyFile(photoPath(name + '.png'), `.audit/desktop/${name}.png`)
// The sample game tells when it starts. For any other the lobby's own bar does.
const playing = page => given ? page.locator('.matchbar .tally').first().waitFor({ state: 'attached', timeout: 60_000 }) : page.frameLocator('iframe').locator('body[data-started="true"]').waitFor({ timeout: 20_000 })
const faults = []

const apps = await Promise.all([launch(), launch()])
try {
  const [host, guest] = await Promise.all(apps.map(async app => (await app.attach()).page))
  for (const page of [host, guest]) page.on('pageerror', error => faults.push(error.message))
  await Promise.all([heading(host, 'Games').waitFor(), heading(guest, 'Games').waitFor()])
  await shot(host, 'games')

  await host.getByLabel('Your name').fill('Morgan')
  await button(host, 'Create party').first().click()
  await heading(host, 'Your party').waitFor()
  assert.equal(await host.getByLabel('Invite link').count(), 0, 'no link before sharing')
  await shot(host, 'party-private')
  await host.getByRole('switch', { name: 'Open to your network' }).check()
  // Sharing listens on loopback only here, so that is the address the link names. The guest gets it as it is.
  const link = await host.getByLabel('Invite link').inputValue()
  assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#join=[A-Z0-9]{8}$/)

  await guest.getByLabel('Your name').fill('River')
  await guest.getByLabel('Join a friend').fill(link.slice(-8))
  await button(guest, 'Join').click()
  await guest.getByRole('alert').filter({ hasText: 'Paste the whole link' }).waitFor()
  await guest.getByLabel('Join a friend').fill(link)
  await button(guest, 'Join').click()
  await heading(guest, "Morgan's party").waitFor()
  await host.locator('.board .name', { hasText: 'River' }).waitFor()
  await shot(host, 'party')
  await shot(guest, 'party-guest')

  const sharing = host.getByRole('switch', { name: 'Open to your network' })
  await sharing.uncheck()
  await host.getByLabel('Invite link').waitFor({ state: 'detached' })
  await button(host, 'Launch').click()
  await host.getByRole('alert').filter({ hasText: 'Open to your network' }).waitFor()
  await heading(guest, "Morgan's party").waitFor()
  await sharing.check()
  assert.equal(await host.getByLabel('Invite link').inputValue(), link)

  if (process.platform === 'win32') await apps[0].reveal()
  await button(host, 'Launch').click()
  await Promise.all([playing(host), playing(guest)])
  await photo(apps[0], 'match')
  if (process.platform === 'win32') {
    const gap = () => host.evaluate(() => innerWidth - document.querySelector('.matchbar .button:last-of-type').getBoundingClientRect().right)
    assert.equal(await gap(), 8, 'fullscreen has no window buttons to avoid')
    await apps[0].press(0x7a)
    await host.locator('html:not([data-fullscreen])').waitFor({ state: 'attached' })
    assert.ok(await gap() > 100, 'the match bar stays clear of the window buttons')
    await photo(apps[0], 'match-window')
  }
  await button(host, 'End match').click()
  await button(host, 'End for everyone?').click()
  await Promise.all([heading(host, 'Your party').waitFor(), heading(guest, "Morgan's party").waitFor()])
  await button(host, 'Settings').click()
  await host.getByRole('radio', { name: 'Dark' }).check()
  await heading(host, 'Settings').waitFor()
  await shot(host, 'settings-dark')
  await button(guest, 'Leave').click()
  await button(guest, 'Leave the party?').click()
  await heading(guest, 'Games').waitFor()
  await host.locator('.rail .party').click()
  await host.locator('.board .name', { hasText: 'River' }).waitFor({ state: 'detached' })
  assert.deepEqual(faults, [])
  console.log('PASS  Two desktop apps invite, join, play and return')
} catch (error) {
  for (const app of apps) console.error(app.output().slice(-1500))
  throw error
} finally {
  await Promise.all(apps.map(app => app.stop()))
  await rm(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
