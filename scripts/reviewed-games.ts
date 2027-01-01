import { join, resolve } from 'node:path'
import { stage } from './stage'

// Only local command-line arguments can name the games the host will run.
// Pair each directory with one expected ID, in the order the caller gave them.
export function reviewedGames(folders: string[], ids: string[] | undefined, usage: string) {
  if (!ids?.length || ids.length !== folders.length || ids.some(id => !id)) throw new Error(usage)
  return folders.map((folder, i) => ({ id: ids[i], root: resolve(folder), sdk: true }))
}

export async function stageReviewed(out: string, registrations: ReturnType<typeof reviewedGames>) {
  try {
    return await stage(out, registrations)
  } catch (error) {
    const file = error as NodeJS.ErrnoException
    if (file.code === 'ENOENT') {
      for (const { id, root } of registrations) {
        if (file.path === join(root, 'game.json')) {
          throw new Error('Choose the ' + id + ' game folder containing game.json.')
        }
        if (file.path === join(root, 'dist', 'index.html')) {
          throw new Error('Build ' + id + ' first. The game folder needs dist/index.html.')
        }
      }
    }
    throw error
  }
}
