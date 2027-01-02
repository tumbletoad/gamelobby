import { app, BrowserWindow, nativeTheme, screen } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Theme } from '../bridge.ts'
import { firstSize, minimum, placement, sizes } from './placement.ts'

// '1' never shows, maximizes or resizes the window to the screen.
// 'desktop' also never shows it, but allows fullscreen because a private desktop holds the window.
export const hidden = process.env.GAMELOBBY_HIDDEN
const themes: Theme[] = ['system', 'light', 'dark']
const isTheme = (value: unknown): value is Theme => themes.includes(value as Theme)

type Saved = { bounds?: unknown; maximized?: unknown; theme?: unknown }

export const background = () => nativeTheme.shouldUseDarkColors ? '#1c1f1e' : '#eef0ef'

/** With flags the page's bridge offers more. They hold no values. */
export function createWindow(flags: string[]) {
  const file = join(app.getPath('userData'), 'window.json')
  let saved: Saved = {}
  try {
    saved = JSON.parse(readFileSync(file, 'utf8')) ?? {}
  } catch {
    // A first start or a damaged file. Defaults apply.
  }
  nativeTheme.themeSource = isTheme(saved.theme) ? saved.theme : 'system'

  let playing = false
  let bar = 48
  let entered = false
  const text = () => nativeTheme.shouldUseDarkColors ? '#eef1ef' : '#1a1d1c'
  // Windows has no call to remove its buttons. Without color they show only under the cursor.
  const overlay = () => playing
    ? { color: '#00000000', symbolColor: '#00000000', height: 0 }
    : { color: background(), symbolColor: text(), height: bar }

  /** On macOS, in the middle of the bar. */
  const lights = () => ({ x: 18, y: Math.round((bar - 14) / 2) })

  const win = new BrowserWindow({
    ...placement(saved.bounds, screen.getAllDisplays().map(d => d.workArea), { minimum, preferred: firstSize(sizes.preferred, screen.getPrimaryDisplay().size) }),
    minWidth: minimum.width, minHeight: minimum.height,
    show: false, title: 'GameLobby', backgroundColor: background(),
    titleBarStyle: 'hidden', titleBarOverlay: overlay(), trafficLightPosition: lights(),
    ...(process.platform === 'linux' && { icon: join(import.meta.dirname, 'icon.png') }),
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      additionalArguments: ['--app-version=' + app.getVersion(), ...flags],
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: true, // Runs the preload in game frames. It gives them no Node.
      devTools: !app.isPackaged, spellcheck: false
    }
  })

  function show() {
    if (hidden) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  win.once('ready-to-show', () => {
    if (!hidden && saved.maximized === true) win.maximize()
    show()
  })

  function paint() {
    if (process.platform === 'darwin') win.setWindowButtonVisibility(!playing)
    else win.setTitleBarOverlay(overlay())
    win.setBackgroundColor(background())
  }
  nativeTheme.on('updated', paint)

  function setFullScreen(on: boolean) {
    if (hidden === '1' || on === win.isFullScreen()) return
    // Windows reports slightly larger normal bounds once the window is fullscreen.
    if (on) saved.bounds = win.getNormalBounds()
    win.setFullScreen(on)
  }
  // Fullscreen draws no window buttons, yet the page's titlebar-area values still describe them.
  const tell = () => win.webContents.send('fullscreen', win.isFullScreen())
  win.on('enter-full-screen', tell)
  win.on('leave-full-screen', tell)
  win.webContents.on('did-finish-load', tell)
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F11') return
    event.preventDefault()
    if (input.isAutoRepeat) return
    entered = false
    setFullScreen(!win.isFullScreen())
  })

  win.on('close', () => {
    const state = { bounds: win.isFullScreen() ? saved.bounds : win.getNormalBounds(), maximized: win.isMaximized(), theme: nativeTheme.themeSource }
    try {
      writeFileSync(file, JSON.stringify(state))
    } catch (error) {
      console.error('Could not save the window state.', error)
    }
  })

  let last = 'false false'
  return {
    win, show, isTheme,
    /** Without a height it is as before the page spoke. */
    setBar(height = 48) {
      if (bar === height) return
      bar = height
      if (process.platform === 'darwin') win.setWindowButtonPosition(lights())
      paint()
    },
    setTheme(theme: Theme) { nativeTheme.themeSource = theme },
    /** Repeating a call is harmless. It does not undo the player's own F11. */
    setPlaying(now: boolean, fullscreen: boolean) {
      if (last === (last = `${now} ${fullscreen}`)) return
      playing = now
      paint()
      if (playing && fullscreen && !win.isFullScreen()) {
        entered = true
        setFullScreen(true)
      } else if (!(playing && fullscreen) && entered) {
        entered = false
        setFullScreen(false)
      }
    }
  }
}
