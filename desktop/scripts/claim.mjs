import { rmSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function running(pid) {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    // It exists but belongs to another account. Any other answer means there is no such process.
    return error.code === 'EPERM'
  }
}

/** Publish first so two writers cannot both pass. CLI tools hold the claim until exit. */
export async function claim(folder, root = join(import.meta.dirname, '..')) {
  const claims = join(root, 'build/claims', folder)
  const mine = String(process.pid)
  await mkdir(claims, { recursive: true })
  const path = join(claims, mine)
  await writeFile(path, '')
  const release = () => {
    process.off('exit', release)
    rmSync(path, { force: true })
  }
  process.once('exit', release)
  try {
    for (const other of await readdir(claims)) {
      if (other === mine || !/^[1-9]\d*$/.test(other)) continue
      if (running(Number(other))) {
        throw new Error(`Process ${other} is already writing the desktop ${folder}. Try again when it finishes.`)
      }
      await rm(join(claims, other), { force: true })
    }
    return release
  } catch (error) {
    release()
    throw error
  }
}
