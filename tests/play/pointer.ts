import type { Browser } from 'playwright-core'

// Some WebKit test builds deny capture even in a focused top-level document.
// Compare with that case so an error specific to the sandbox still fails the test.
export async function checkWebKitPointer(browser: Browser) {
  const top = await browser.newPage()
  try {
    await top.setContent('<button>Test pointer</button>')
    await top.evaluate(() => {
      const body = document.body
      document.addEventListener('pointerlockerror', () => { body.dataset.capture = 'denied' }, { once: true })
      document.addEventListener('pointerlockchange', () => {
        body.dataset.capture = document.pointerLockElement === body ? 'locked' : 'denied'
      }, { once: true })
      document.querySelector('button')!.onclick = () => {
        try {
          body.requestPointerLock()?.catch(() => { body.dataset.capture = 'denied' })
        } catch { body.dataset.capture = 'denied' }
      }
    })
    await top.bringToFront()
    await top.getByRole('button').click()
    await top.waitForFunction(() => !!document.body.dataset.capture)
    return await top.locator('body').getAttribute('data-capture') === 'locked'
  } finally { await top.close() }
}
