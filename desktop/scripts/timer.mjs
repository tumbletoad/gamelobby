import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const source = join(import.meta.dirname, '../native/timer.c')
const needs = 'The timer needs 64-bit Windows, the C++ x64 tools of Visual Studio and a Windows SDK. Leave out --with-timer for a normal package.'

const run = (file, args, options) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, ...options })

/** The local compiler with exactly the folders it needs. Settings of the shell that started this do not count. */
async function compiler() {
  const programs = process.env['ProgramFiles(x86)']
  const system = join(process.env.SystemRoot, 'System32')
  const studio = run(join(programs, 'Microsoft Visual Studio/Installer/vswhere.exe'), ['-latest', '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath']).trim()
  const version = (await readFile(join(studio, 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'), 'utf8')).trim()
  const tools = join(studio, 'VC/Tools/MSVC', version)
  const kits = /KitsRoot10\s+REG_SZ\s+(.+)/.exec(run(join(system, 'reg.exe'),
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots', '/v', 'KitsRoot10', '/reg:32']))[1].trim()
  const number = name => Number(name.split('.')[2])
  const sdk = (await readdir(join(kits, 'Include'))).filter(name => /^10\.0\.\d+\.0$/.test(name) &&
    existsSync(join(kits, 'Include', name, 'um/windows.h')) && existsSync(join(kits, 'Lib', name, 'um/x64/kernel32.lib')))
    .sort((a, b) => number(b) - number(a))[0]
  if (!sdk) throw new Error('No Windows SDK')
  const bin = join(tools, 'bin/Hostx64/x64')
  return { file: join(bin, 'cl.exe'), env: {
    SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: bin + ';' + system,
    INCLUDE: [join(tools, 'include'), ...['ucrt', 'shared', 'um'].map(part => join(kits, 'Include', sdk, part))].join(';'),
    LIB: [join(tools, 'lib/x64'), ...['ucrt', 'um'].map(part => join(kits, 'Lib', sdk, part, 'x64'))].join(';')
  } }
}

/** Compile our own source. The size and digest go into the app, which passes them on, so the server accepts this file only. */
export async function buildTimer(out) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error(needs)
  const { file: cl, env } = await compiler().catch(cause => { throw new Error(needs, { cause }) })
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  const file = resolve(out, 'gamelobby-timer.exe')
  try {
    run(cl, ['/nologo', '/std:c17', '/utf-8', '/W4', '/WX', '/O2', '/MT', '/GS', '/sdl', '/guard:cf', '/Brepro', '/Fe:' + file, source,
      '/link', '/nologo', '/INCREMENTAL:NO', '/Brepro', '/DYNAMICBASE', '/NXCOMPAT', '/CETCOMPAT', '/guard:cf'], { cwd: out, env })
  } catch (error) {
    throw new Error('The timer did not compile.\n' + (error.stdout || error.message))
  }
  const bytes = await readFile(file)
  return { file, receipt: { size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') } }
}
