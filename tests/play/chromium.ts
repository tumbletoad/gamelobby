// Desktop Chrome can move the Windows cursor when a headless game releases
// pointer lock. The standalone shell exercises the same API with a virtual
// cursor. Never fall back to desktop Chrome if the shell is missing.
export function testChannel(platform: NodeJS.Platform = process.platform, requested = process.env.BROWSER_CHANNEL) {
  return platform === 'win32' ? 'chromium-headless-shell' : requested || 'chrome'
}
