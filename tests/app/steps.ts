// The first steps of a player, for every test that starts a party through the page.

import type { Locator, Page } from 'playwright-core'

const pressed = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true })

/** A field of the page for parties. That page opens unless the field is in view already. */
async function field(page: Page, label: string) {
  await page.locator('h1').first().waitFor()
  if (!await page.getByLabel(label).isVisible()) await page.locator('.rail .party').click()
  return page.getByLabel(label)
}
export const nameField = (page: Page) => field(page, 'Your name')
export const enterName = async (page: Page, name: string) => (await nameField(page)).fill(name)
export const pasteInvitation = async (page: Page, link: string) => (await field(page, 'Join a friend')).fill(link)
/** Opens one game in the library, the first unless named, and gives its part of the page. */
export async function openGame(page: Page, name = '') {
  await page.locator('h1').first().waitFor()
  await page.locator('.rail .games').click()
  const game = page.locator('.game', { hasText: name }).first(), title = game.locator('h3 button')
  if (await title.getAttribute('aria-expanded') !== 'true') await title.click()
  return game
}
/** Without a name the party forms first and then takes the first game it is offered. */
export async function createParty(page: Page, name?: string) {
  if (name) return pressed(await openGame(page, name), 'Create party').click()
  await page.locator('.rail .party').click()
  await pressed(page.locator('.start'), 'Create party').click()
  await page.locator('.ideas li button').first().click()
}
