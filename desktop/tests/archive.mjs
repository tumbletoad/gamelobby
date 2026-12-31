// Check a fresh desktop package without opening a window. Run in desktop/ after npm run package.
import { extractFile, getRawHeader, listPackage, statFile } from '@electron/asar'
import { FuseState, FuseV1Options as Fuse, getCurrentFuseWire } from '@electron/fuses'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { 'with-timer': { type: 'boolean', default: false } } })
const folder = join(import.meta.dirname, '..', 'out', 'GameLobby-' + process.platform + '-' + process.arch)
const binary = join(folder, { win32: 'GameLobby.exe', darwin: 'GameLobby.app', linux: 'GameLobby' }[process.platform])
const resources = process.platform === 'darwin' ? join(binary, 'Contents', 'Resources') : join(folder, 'resources')
const archive = join(resources, 'app.asar')
const dist = join(import.meta.dirname, '../../dist')
const stage = join(import.meta.dirname, '../build/app')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const wire = await getCurrentFuseWire(binary)
assert.equal(wire.version, '1')
for (const name of ['RunAsNode', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments']) {
  assert.equal(wire[Fuse[name]], FuseState.DISABLE, name)
}
assert.equal(wire[Fuse.OnlyLoadAppFromAsar], FuseState.ENABLE)
if (process.platform !== 'linux') assert.equal(wire[Fuse.EnableEmbeddedAsarIntegrityValidation], FuseState.ENABLE)

// An old executable can have the right fuses and still refer to the wrong archive.
const header = sha256(getRawHeader(archive).headerString)
if (process.platform === 'win32') {
  const { NtExecutable, NtExecutableResource } = await import('pe-library')
  const pe = NtExecutable.from(await readFile(binary))
  const records = NtExecutableResource.from(pe).entries.filter(entry =>
    String(entry.type).toUpperCase() === 'INTEGRITY' && String(entry.id).toUpperCase() === 'ELECTRONASAR')
  assert.equal(records.length, 1)
  const rows = JSON.parse(Buffer.from(records[0].bin).toString('utf8').replace(/\0+$/, ''))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].file.toLowerCase().replaceAll('\\', '/'), 'resources/app.asar')
  assert.equal(rows[0].alg.toLowerCase(), 'sha256')
  assert.equal(rows[0].value, header, 'Windows archive header')
} else if (process.platform === 'darwin') {
  const { execFileSync } = await import('node:child_process')
  const file = join(binary, 'Contents', 'Info.plist')
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]))
  const record = plist.ElectronAsarIntegrity['Resources/app.asar']
  assert.equal(record.algorithm.toLowerCase(), 'sha256')
  assert.equal(record.hash, header, 'Mac archive header')
}

// Compare against the actual host, so packaging an older build or dropping a map fails here.
const expected = new Map(['LICENSE', 'icon.png', 'main.mjs', 'preload.cjs', 'package.json'].map(name => [name, join(stage, name)]))
for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue
  assert.ok(entry.isFile(), entry.name)
  const file = join(entry.parentPath, entry.name)
  expected.set(join('lobby', relative(dist, file)), file)
}
for (const name of ['catalog.json', 'routes.json', 'server.mjs', 'worker.mjs']) assert.ok(expected.has(join('lobby', name)), name)
const files = listPackage(archive).map(name => name.slice(1)).filter(name => !statFile(archive, name, false).files)
assert.deepEqual(files.sort(), [...expected.keys()].sort())
for (const [name, file] of expected) {
  const info = statFile(archive, name, false)
  assert.ok(!info.link && !info.unpacked, name)
  const actual = extractFile(archive, name, false)
  assert.equal(info.integrity.algorithm, 'SHA256', name)
  assert.equal(info.integrity.hash, sha256(actual), name)
  const original = await readFile(file)
  // Electron Packager formats this file during the build.
  if (name === 'package.json') assert.deepEqual(JSON.parse(actual), JSON.parse(original))
  else assert.ok(actual.equals(original), name)
}

const timer = 'gamelobby-timer.exe'
const beside = await readdir(resources)
assert.ok(!beside.includes('app') && !beside.includes('app.asar.unpacked'))
assert.equal(beside.includes(timer), values['with-timer'], timer)
if (values['with-timer']) {
  assert.equal(process.platform, 'win32')
  const file = join(resources, timer)
  const stat = await lstat(file)
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 1_000_000, 'server timer size limit')
  const bytes = await readFile(file)
  assert.equal(bytes.length, stat.size)
  const main = extractFile(archive, 'main.mjs').toString('utf8')
  assert.match(main, new RegExp('\\bsize:\\s*' + bytes.length + ',\\s*digest:\\s*"' + sha256(bytes) + '"'), 'timer receipt')
}
console.log('Checked %d files in %s', files.length, archive)
