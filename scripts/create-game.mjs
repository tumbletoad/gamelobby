import { join } from 'node:path'
import { createGame } from './starter.ts'

const how = `npm run create:game -- <game-id>
Try npm run create:game -- club-match

Use 1 to 48 lowercase letters, digits or hyphens, beginning with a letter.
Copies an optional example into a sibling folder and links the local SDK. Leaves existing folders and installed dependencies alone.`

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log(how)
} else {
  try {
    if (args.length !== 1) throw new Error(how)
    const id = args[0]
    const path = await createGame(join(import.meta.dirname, '..'), id)
    console.log(`Created ${path}

In the new folder, run
  npm ci --ignore-scripts --include=dev --include=optional
  npm run build
  npm test

Then in GameLobby, open a two-player party with
  npm run try:game -- ../${id} --trust-game ${id} --players 2 --map court

The new README.md links the SDK and integration guide.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
