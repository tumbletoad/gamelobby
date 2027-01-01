// Desktop Chrome can move the Windows cursor when a headless game releases
// pointer lock. The standalone shell exercises the same API with a virtual
// cursor. Never fall back to desktop Chrome if the shell is missing.
export function testChannel(platform: NodeJS.Platform = process.platform, requested = process.env.BROWSER_CHANNEL) {
  return platform === 'win32' ? 'chromium-headless-shell' : requested || 'chrome'
}

// Real 3D matches need frames fast enough to sample input. Let the shell
// choose the usual device instead of forcing software rendering.
export function gameBrowserArgs(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? ['--enable-gpu'] : []
}
