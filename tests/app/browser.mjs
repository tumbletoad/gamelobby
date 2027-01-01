import * as playwright from 'playwright-core'

/** BROWSER picks firefox or webkit from a Playwright install. The default is desktop Chrome. */
export const engine = process.env.BROWSER || 'chromium'

export const launch = options => playwright[engine].launch({
  headless: true, ...(engine === 'chromium' && { channel: process.env.BROWSER_CHANNEL || 'chrome' }), ...options
})
