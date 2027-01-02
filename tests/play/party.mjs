import { button, label, changeMap } from './seat.mjs'
import { createParty, enterName } from '../app/steps.ts'

// A separate browser context gives each player a private name, cache and history.
// Exercise the same party controls that a guest would, leaving Launch to the host.
export async function openParty(browser, base, mapIndex, count, prepare) {
  async function visit(url, name, action) {
    const page = await browser.newPage({ viewport: null })
    page.setDefaultTimeout(15_000)
    await prepare?.(page, name)
    await page.goto(url)
    await enterName(page, name)
    await action(page)
    await button(page, 'Leave').waitFor()
    return page
  }
  const first = await visit(base, 'Player 1', createParty)
  // The suggested game and map may suit a party of one better than the requested one.
  await changeMap(first).click()
  await first.getByRole('dialog').locator('.choice').nth(mapIndex).click()
  await button(first, 'Use this map').click()
  const invitation = new URL(first.url())
  if (invitation.origin !== new URL(base).origin || !/^#join=[A-Z2-9]{8}$/.test(invitation.hash)) {
    throw new Error('Expected an invitation on the test host')
  }
  const players = [first]
  for (let i = 2; i <= count; i++) {
    const name = 'Player ' + i
    players.push(await visit(invitation.href, name, page => button(page, 'Join party').click()))
    await first.locator('.members .name', { hasText: name }).waitFor()
  }
  await first.bringToFront()
  return players
}
