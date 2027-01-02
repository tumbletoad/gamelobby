import { app, clipboard, ipcMain, Menu, session, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import type { FromHost } from '../../relay/messages.ts'
import type { Resolved } from '../bridge.ts'
import { guardContents, guardSession } from './guard.ts'
import { createGuide } from './guide.ts'
import { createInternet, newLocalKey, readPublisher, readSetup } from './internet.ts'
import { createHandover, parseInvite, revision } from './invite.ts'
import { createSaved } from './saved.ts'
import { isBar } from './placement.ts'
import { createLobby } from './server.ts'
import { createSharing } from './sharing.ts'
import { statusPage } from './status.ts'
import { createWindow } from './window.ts'

/** Filled in by a package with the optional timer beside it. The server finds that file by itself and accepts no other. */
declare const __TIMER__: { size: number; digest: string } | null

const { env } = process
const ports = env.GAMELOBBY_PORT ? [Number(env.GAMELOBBY_PORT)] : [4200, 4202, 4203]
const sharePort = Number(env.GAMELOBBY_SHARE_PORT ?? 4201)
const shareHost = env.GAMELOBBY_SHARE_HOST ?? '0.0.0.0'

app.setName('GameLobby')
app.setAppUserModelId('io.github.tumbletoad.gamelobby')
app.enableSandbox()

if (app.requestSingleInstanceLock()) void app.whenReady().then(run)
else app.quit()

function run() {
  // macOS needs the standard menu for its editing and quit shortcuts.
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null)

  const setup = readSetup(join(app.getPath('userData'), 'internet.json'))
  const saved = createSaved(app.getPath('userData'), () => session.defaultSession.clearStorageData({ storages: ['localstorage'] }))
  const window = createWindow(setup ? ['--internet'] : [])
  const { win } = window
  const page = win.webContents
  const ui = () => 'http://127.0.0.1:' + lobby.port()
  let friend: string | null = null
  // A hidden run opens nothing on the screen.
  const browser = createHandover(async link => { if (!env.GAMELOBBY_HIDDEN) await shell.openExternal(link) })
  let attempt = 0

  const lobby = createLobby(join(import.meta.dirname, 'lobby/server.mjs'), ports, {
    // An open page reconnects by itself after a restart. It may be in a friend's party.
    started() {
      lobby.post({ type: 'sharing-port', port: sharing.state().port })
      internet?.started()
      // Only a party this page made may use the timer.
      if (__TIMER__) lobby.post({ type: 'timer-setup', ...__TIMER__, localKey })
    },
    ready: () => { if (URL.parse(page.getURL())?.origin !== ui()) void load(ui() + '/') },
    failed: detail => void load(statusPage(detail)),
    message(message) {
      if (message.type === 'internet-state' || message.type === 'internet-link') internet?.received(message as FromHost)
    }
  })
  const sharing = createSharing(shareHost, sharePort, lobby.port, state => {
    lobby.post({ type: 'sharing-port', port: state.port })
    page.send('sharing', state)
  })
  const internet = setup && createInternet(setup, {
    post: lobby.post, changed: state => page.send('internet', state), write: text => clipboard.writeText(text)
  })
  const localKey = internet?.localKey ?? (__TIMER__ ? newLocalKey() : undefined)
  const load = (url: string) => win.loadURL(url).catch(error => console.error('Could not load the page.', error))

  function leave() {
    attempt++
    friend = null
    browser.offer(null)
  }

  guardSession(session.defaultSession, ui, () => friend, localKey)
  const guide = createGuide()
  guardContents(page, ui, guide.options)
  page.on('did-create-window', guide.opened)
  page.on('will-frame-navigate', () => { if (page.getURL().startsWith('data:')) lobby.start() })
  // Only a page that really loads starts over. A denied navigation keeps the party.
  page.on('did-navigate', () => {
    leave()
    guide.close()
    internet?.set(null)
    window.setPlaying(false, false)
    window.setBar()
  })
  page.on('render-process-gone', (_, { reason }) => {
    if (reason !== 'clean-exit') void load(statusPage(`The page stopped. Reason: ${reason}.`))
  })

  const trusted = ({ sender, senderFrame }: IpcMainEvent | IpcMainInvokeEvent) =>
    sender === page && senderFrame === page.mainFrame && senderFrame.origin === ui()
  function handle(channel: string, action: (value: unknown) => unknown) {
    ipcMain.handle(channel, (event, value) => {
      if (!trusted(event)) throw new Error('Not allowed.')
      return action(value)
    })
  }
  /** The page waits for the answer, so there always is one. */
  function answer(channel: string, action: (...values: unknown[]) => unknown) {
    ipcMain.on(channel, (event, ...values) => {
      let result: unknown = null
      try {
        if (trusted(event)) result = action(...values)
      } catch (error) {
        console.error(error)
      }
      event.returnValue = result
    })
  }
  function text(value: unknown): string {
    if (typeof value !== 'string' || value.length > 4096) throw new TypeError('Expected a short text.')
    return value
  }

  handle('sharing', sharing.state)
  handle('set-sharing', on => {
    if (typeof on !== 'boolean') throw new TypeError('Expected true or false.')
    return sharing.set(on)
  })
  if (internet) {
    handle('internet', internet.state)
    handle('set-internet', party => internet.set(readPublisher(party)))
    handle('renew-internet', internet.renew)
    handle('copy-internet-link', internet.copy)
  }
  handle('resolve-invite', value => resolve(text(value)))
  handle('leave-host', leave)
  handle('open-invite', browser.open)
  handle('copy', value => clipboard.writeText(text(value)))
  answer('saved', saved.read)
  answer('save', (changes, takesOlder) => saved.write(changes, takesOlder === true))
  answer('keep-history', saved.keepHistory)
  handle('clear-history', saved.clearHistory)
  ipcMain.on('show-guide', event => { if (trusted(event)) guide.show() })
  ipcMain.on('set-theme', (event, theme) => {
    if (trusted(event) && window.isTheme(theme)) window.setTheme(theme)
  })
  ipcMain.on('set-bar', (event, height) => {
    if (trusted(event) && isBar(height)) window.setBar(height)
  })
  ipcMain.on('set-playing', (event, playing, fullscreen) => {
    if (trusted(event) && typeof playing === 'boolean' && typeof fullscreen === 'boolean') window.setPlaying(playing, fullscreen)
  })

  // Same network stack as the page's sockets, but without its cookies, cache or request filter.
  const outside = session.fromPartition('invites')
  outside.setPermissionRequestHandler((_, __, done) => done(false))
  async function resolve(invitation: string): Promise<Resolved> {
    const mine = ++attempt
    browser.offer(null)
    const invite = parseInvite(invitation)
    if (!invite) return { ok: false, reason: 'invalid' }
    const fetch = outside.fetch.bind(outside) as typeof globalThis.fetch
    const [theirs, own] = await Promise.all([revision(invite.origin, fetch), revision(ui(), fetch)])
    // Leaving or pasting another invitation overrules this one.
    if (!theirs || !own || mine !== attempt) return { ok: false, reason: 'unreachable' }
    if (theirs !== own) {
      browser.offer(invite)
      return { ok: false, reason: 'version' }
    }
    friend = invite.origin
    return { ok: true, socketUrl: invite.origin.replace('http', 'ws') + '/ws', code: invite.code }
  }

  app.on('second-instance', window.show)
  app.on('activate', window.show)
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => {
    saved.quit()
    lobby.stop()
  })
  lobby.start()
}
