// The first steps of a player, for every test that starts a party through the page.

import type { Locator, Page } from 'playwright-core'

const pressed = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true })

/** A field of the page for parties. That page opens unless the field is in view already. */
async function field(page: Page, label: string) {
  await page.locator('h1').first().waitFor({ state: 'attached' })
  if (!await page.getByLabel(label).isVisible()) await toPage(page, 'party')
  return page.getByLabel(label)
}
export const nameField = (page: Page) => field(page, 'Your name')
export const enterName = async (page: Page, name: string) => (await nameField(page)).fill(name)
export const pasteInvitation = async (page: Page, link: string) => (await field(page, 'Join a friend')).fill(link)
/** Goes to a page with the rail. A game or a guide in front of it goes first, and a panel leaves room for both. */
export async function toPage(page: Page, name: string) {
  const covers = page.locator('.documents:not([data-at=side])')
  if (await covers.count()) await covers.getByRole('button', { name: 'Close', exact: true }).click()
  await page.locator('.rail .' + name).click()
}
/** Opens one game in the library, the first unless named, and gives its page. The only game of a host is there already. */
export async function openGame(page: Page, name = '') {
  await page.locator('h1').first().waitFor({ state: 'attached' })
  await toPage(page, 'games')
  await page.locator('.library [data-game]').first().waitFor()
  if (await page.locator('.library .game-page').count()) return page.locator('.library .game-page')
  await page.locator('.library .game', { hasText: name }).first().locator('h3 button').click()
  return page.locator(`.pane .game-page${name && `[aria-label="${name}"]`}`)
}
/** Without a name the party forms first and then takes the first game it is offered. */
export async function createParty(page: Page, name?: string) {
  if (name) return pressed(await openGame(page, name), 'Create party').click()
  await toPage(page, 'party')
  await pressed(page.locator('.start'), 'Create party').click()
  await page.locator('.ideas li button').first().click()
}
