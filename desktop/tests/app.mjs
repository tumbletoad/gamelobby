import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

export const root = join(import.meta.dirname, '..')
const work = process.env.GAMELOBBY_WORK ?? join(root, 'build/test')
export const windows = process.platform === 'win32'

export async function until(what, check, limit = 20_000) {
  const end = Date.now() + limit
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what)
    await sleep(50)
  }
}

/** Child processes of the app, as { pid, line }. */
export function children(pid) {
  if (windows) {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`
    return parse(execFileSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8' }))
  }
  return parse(execFileSync('ps', ['-A', '-o', 'ppid=,pid=,args='], { encoding: 'utf8' }).split('\n')
    .map(line => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(m => m?.[1] === String(pid)).map(m => m[2]).join('\n'))
}
const parse = text => text.split('\n').map(line => /^(\d+) (.*)$/.exec(line.trim())).filter(Boolean)
  .map(([, pid, line]) => ({ pid: Number(pid), line }))
export const lobbyProcess = pid => children(pid).find(c => c.line.includes('node.mojom.NodeService'))?.pid
export const alive = pid => { try { return process.kill(pid, 0) } catch { return false } }

export const command = JSON.parse(process.env.GAMELOBBY_COMMAND ?? '[]')
export const packaged = command.length === 1
export const shot = name => join(work, 'shots', (packaged ? 'packaged-' : '') + name)

const WM = { activate: 0x6, setFocus: 0x7, close: 0x10, keyDown: 0x100, keyUp: 0x101 }

/** Start the app where nobody can see it. Every listener stays on loopback. */
export async function launch({ env = {}, data } = {}) {
  data ??= await mkdtemp(join(work, 'data-'))
  const signal = data + '-desktop'
  await rm(join(data, 'DevToolsActivePort'), { force: true })
  const settings = { ...process.env, GAMELOBBY_HIDDEN: windows ? 'desktop' : '1', GAMELOBBY_PORT: '0',
    GAMELOBBY_SHARE_HOST: '127.0.0.1', GAMELOBBY_SHARE_PORT: '0', ...env }
  delete settings.ELECTRON_RUN_AS_NODE
  const line = [...command, `--user-data-dir=${data}`, '--remote-debugging-port=0']
  const started = performance.timeOrigin + performance.now()
  const host = windows
    ? spawn('pwsh', ['-NoProfile', '-File', join(root, 'tests/private-desktop.ps1'),
      '-CommandLine', line.map(a => `"${a}"`).join(' '), '-Capture', signal], { env: settings })
    : spawn(line[0], line.slice(1), { env: settings })
  let output = ''
  host.stdout.on('data', chunk => { output += chunk })
  host.stderr.on('data', chunk => { output += chunk })
  let end, forced = false
  const exited = new Promise(resolve => host.once('exit', (code, signal) => { end = { code, signal, forced }; resolve(code) }))
  const pid = windows ? Number(await until('the process', () => /pid (\d+)/.exec(output)?.[1])) : host.pid
  const app = { pid, data, exited, started, output: () => output,
    attach: () => attach().catch(async error => { await app.stop(); throw error }),
    /** Messages as Windows delivers them, to this window only. The debugger's key events bypass the shell. */
    async post(...messages) {
      await writeFile(signal + '.tmp', messages.map(m => m.join(' ')).join('\n'))
      await rename(signal + '.tmp', signal + '.post')
      await until('the messages', () => !existsSync(signal + '.post'))
    },
    press: key => app.post([WM.activate, 1], [WM.setFocus, 0], [WM.keyDown, key], [WM.keyUp, key]),
    close: () => windows ? app.post([WM.close, 0]) : host.kill(),
    /** Closes it and requires that it ends by itself without an error. A crash, also an earlier one, is no close. */
    async quit() {
      if (end) throw new Error('The app ended before it was closed: ' + JSON.stringify(end))
      await app.close()
      await until('the app to close', () => end)
      assert.deepEqual(end, { code: 0, signal: null, forced: false })
    },
    /** What Windows draws, native buttons included. False if there is no visible window. */
    async photo(name) {
      if (!windows) return false
      await sleep(300)
      await writeFile(signal + '.go', '')
      await until('a capture', () => !existsSync(signal + '.go'))
      if (!existsSync(signal + '.png')) return false
      await rename(signal + '.png', shot(name))
      return true
    },
    /** Leaving fullscreen marks a window visible, here on the private desktop only. */
    async reveal() {
      await app.page.evaluate(() => { gamelobby.setPlaying(true, true); gamelobby.setPlaying(false, false) })
      await sleep(500)
    },
    targets: async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(t => t.type === 'page'),
    /** Ends it in any case, and tells how it ended. Once it has, its number may belong to another process. */
    async stop(keep = false) {
      await app.browser?.close().catch(() => {})
      if (!end && alive(pid)) {
        forced = true
        if (windows) try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {}
        else host.kill('SIGKILL')
      }
      await exited
      if (!keep) await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      return end
    }
  }
  let port
  async function attach() {
    [port] = (await until('the debugging port', () =>
      readFile(join(data, 'DevToolsActivePort'), 'utf8').catch(() => null))).split('\n')
    // Playwright does not notice an Electron window that opens after it connects.
    await until('the window', async () => (await app.targets()).some(t => /^(http|data):/.test(t.url)))
    app.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    app.page = await until('the page', () => app.browser.contexts()[0]?.pages()[0])
    app.page.setDefaultTimeout(15_000)
    // Playwright pins the light theme unless told otherwise.
    await app.page.emulateMedia({ colorScheme: null })
    return app
  }
  return app
}
