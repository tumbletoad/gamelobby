import assert from 'node:assert/strict'
import { test } from 'node:test'
import { testChannel } from './chromium.ts'

test('Windows capture checks stay in the standalone shell even with a desktop channel set', () => {
  for (const channel of ['', 'chrome', 'chromium', 'msedge']) {
    assert.equal(testChannel('win32', channel), 'chromium-headless-shell')
  }
})

test('other platforms keep their default browser and channel overrides', () => {
  assert.equal(testChannel('linux', ''), 'chrome')
  assert.equal(testChannel('darwin', 'chrome-beta'), 'chrome-beta')
})
