import { flipFuses, FuseV1Options as Fuse, FuseVersion } from '@electron/fuses'
import { packager } from '@electron/packager'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildApp, claim } from './build.mjs'
import { buildTimer } from './timer.mjs'

const root = join(import.meta.dirname, '..')

/** Turn a staged app into a runnable folder for this platform. Extra files stay outside the archive. Returns that folder. */
export async function pack(app, out, extraResource = []) {
  const installed = async file => JSON.parse(await readFile(join(root, 'node_modules/electron', file), 'utf8'))
  const electron = await installed('package.json')
  // The installed package names the right digest of every file, so a copy in the cache needs no network.
  const checksums = await installed('checksums.json')
  // By default the packager starts by emptying one temporary folder that all its runs on a computer share.
  const staging = await mkdtemp(join(tmpdir(), 'gl-'))
  const [folder] = await packager({
    dir: app, out, tmpdir: staging, overwrite: true, quiet: true, prune: false, asar: true, extraResource,
    electronVersion: electron.version, download: { cacheRoot: join(root, 'build/cache'), checksums },
    icon: join(root, 'icon/icon'), appBundleId: 'io.github.tumbletoad.gamelobby',
    appCategoryType: 'public.app-category.games',
    win32metadata: { CompanyName: 'GameLobby', FileDescription: 'GameLobby' }
  }).finally(() => rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    .catch(error => console.warn('Could not remove the temporary folder.', error)))
  const mac = process.platform === 'darwin'
  // The interface is English. The other languages only translate Chromium's own strings.
  if (!mac) for (const file of await readdir(join(folder, 'locales'))) {
    if (file !== 'en-US.pak') await rm(join(folder, 'locales', file))
  }
  const binary = { win32: 'GameLobby.exe', darwin: 'GameLobby.app', linux: 'GameLobby' }[process.platform]
  await flipFuses(join(folder, binary), {
    version: FuseVersion.V1, strictlyRequireAllFuses: true, resetAdHocDarwinSignature: mac,
    [Fuse.RunAsNode]: false,
    [Fuse.EnableCookieEncryption]: false,
    [Fuse.EnableNodeOptionsEnvironmentVariable]: false,
    [Fuse.EnableNodeCliInspectArguments]: false,
    [Fuse.EnableEmbeddedAsarIntegrityValidation]: process.platform !== 'linux',
    [Fuse.OnlyLoadAppFromAsar]: true,
    [Fuse.LoadBrowserProcessSpecificV8Snapshot]: false,
    [Fuse.GrantFileProtocolExtraPrivileges]: false,
    [Fuse.WasmTrapHandlers]: true
  })
  return folder
}

// One process stages and packs, so no other build can change the app in between.
if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, out: { type: 'string' }, 'with-timer': { type: 'boolean' } } })
  await claim('app')
  const timer = values['with-timer'] && await buildTimer(join(root, 'build/timer'))
  const app = await buildApp({ dist: values.dist, timer: timer?.receipt })
  console.log(await pack(app, resolve(values.out ?? join(root, 'out')), timer ? [timer.file] : []))
}
