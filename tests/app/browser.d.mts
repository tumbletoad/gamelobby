import type { Browser } from 'playwright-core'

export const engine: 'chromium' | 'firefox' | 'webkit'
export function launch(): Promise<Browser>
