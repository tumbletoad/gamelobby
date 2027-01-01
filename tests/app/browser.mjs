import * as playwright from 'playwright-core'
import { testChannel } from '../play/chromium.ts'

/** BROWSER picks firefox or webkit from a Playwright install. */
export const engine = process.env.BROWSER || 'chromium'

export const launch = options => playwright[engine].launch({
  ...options, headless: true, ...(engine === 'chromium' && { channel: testChannel() })
})
