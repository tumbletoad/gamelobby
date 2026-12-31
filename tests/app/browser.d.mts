import type { Browser, LaunchOptions } from 'playwright-core'

export const engine: 'chromium' | 'firefox' | 'webkit'
export function launch(options?: LaunchOptions): Promise<Browser>
