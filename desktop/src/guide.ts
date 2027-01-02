import { app, screen, type BrowserWindow, type BrowserWindowConstructorOptions } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { firstSize, placement } from './placement.ts'
import { background, hidden } from './window.ts'

const sizes = { minimum: { width: 360, height: 400 }, preferred: { width: 720, height: 800 } }

/** The one other window, which the page opens and draws in. It stands on its own, so it stays where it is while the lobby is in fullscreen. */
export function createGuide() {
  const file = join(app.getPath('userData'), 'guide.json')
  let open: BrowserWindow | undefined
  let saved: { bounds?: unknown; maximized?: unknown } = {}
  try {
    saved = JSON.parse(readFileSync(file, 'utf8')) ?? {}
  } catch {
    // It never opened before, or the file is damaged.
  }
  return {
    /** Null while it is open. */
    options: (): BrowserWindowConstructorOptions | null => open ? null : {
      ...placement(saved.bounds, screen.getAllDisplays().map(d => d.workArea), { ...sizes, preferred: firstSize(sizes.preferred, screen.getPrimaryDisplay().size) }),
      minWidth: sizes.minimum.width, minHeight: sizes.minimum.height,
      show: !hidden, title: 'GameLobby', backgroundColor: background(), autoHideMenuBar: true,
      ...(process.platform === 'linux' && { icon: join(import.meta.dirname, 'icon.png') }),
      webPreferences: { preload: undefined }
    },
    opened(win: BrowserWindow) {
      open = win
      const { webContents } = win
      webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      webContents.on('will-frame-navigate', event => event.preventDefault())
      if (!hidden && saved.maximized === true) win.maximize()
      // The lobby can take it along without a word, so remember each move.
      const note = () => { saved = { bounds: win.getNormalBounds(), maximized: win.isMaximized() } }
      for (const event of ['resize', 'move', 'maximize', 'unmaximize'] as const) win.on(event as 'resize', note)
      note()
      win.once('closed', () => {
        open = undefined
        try {
          writeFileSync(file, JSON.stringify(saved))
        } catch (error) {
          console.error('Could not save the place of the guide.', error)
        }
      })
    },
    show() {
      if (!open || hidden) return
      if (open.isMinimized()) open.restore()
      open.focus()
    },
    close: () => open?.destroy()
  }
}
