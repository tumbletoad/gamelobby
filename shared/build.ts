import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'

/**
 * A local source build reads its catalog at startup but opens modules and assets
 * on demand. Publish a claim before checking the others, so a host and a build
 * can never both pass the check. Multiple hosts may share one finished build.
 * Packaged copies are independent, and need no writable directory.
 */
export function claimBuild(dist: string, role: 'host' | 'build') {
  const local = resolve(dist)
  const audit = join(dirname(local), '.audit')
  if (basename(local) !== 'dist' || !existsSync(audit) || process.versions.electron) return
  if (realpathSync(audit) !== audit) throw new Error('Expected a local build directory')
  const mine = 'gamelobby-' + role + '-' + process.pid + '-' + randomUUID() + '.lock'
  const path = join(audit, mine)
  writeFileSync(path, '', { flag: 'wx' })
  const release = () => {
    process.off('exit', release)
    rmSync(path, { force: true })
  }
  try {
    for (const other of readdirSync(audit)) {
      if (other === mine) continue
      const match = /^gamelobby-(host|build)-([1-9]\d{0,8})-[a-f0-9-]{36}\.lock$/.exec(other)
      if (!match || (role === 'host' && match[1] === 'host')) continue
      try {
        process.kill(Number(match[2]), 0) // Check existence only, without sending a signal.
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          rmSync(join(audit, other), { force: true })
          continue
        }
      }
      const reason = match[1] === 'host'
        ? 'Stop the running GameLobby host before rebuilding. Its current files are unchanged.'
        : 'A GameLobby build is being published. Try again when it finishes.'
      throw new Error(reason + ' Check process ' + match[2] + ' and .audit/' + other)
    }
    process.once('exit', release)
    return release
  } catch (error) {
    release()
    throw error
  }
}
