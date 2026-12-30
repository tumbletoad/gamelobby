import { copyFile, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { reviewedGames, stageReviewed } from './reviewed-games.ts'

const usage = [
  'npm run pack:party -- <folder> --trust-game <game ID> [<folder> --trust-game <game ID> ...]',
  'Pack only SDK games you wrote or reviewed. The host code can access your computer.',
  'Use npm run check:game to inspect a build without running it.',
  'This creates a separate host in parties/. Start it when you want to play.'
].join('\n')

async function pack() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'trust-game': { type: 'string', multiple: true }, help: { type: 'boolean' }
  } })
  if (values.help) return console.log(usage)
  const games = reviewedGames(positionals, values['trust-game'], usage)
  const parent = join(await realpath('.'), 'parties')
  await mkdir(parent, { recursive: true })
  if (await realpath(parent) !== parent) throw new Error('Expected a local output directory')
  const work = await mkdtemp(join(parent, 'party-'))
  try {
    const catalog = await stageReviewed(join(work, 'dist'), games)
    await copyFile(new URL('../LICENSE', import.meta.url), join(work, 'LICENSE'))
    // An interrupted export must never leave a launcher for a partial host.
    await copyFile(new URL('party-host.mjs', import.meta.url), join(work, '.play.mjs'))
    await rename(join(work, '.play.mjs'), join(work, 'play.mjs'))
    const launch = 'node parties/' + basename(work) + '/play.mjs'
    for (const { id, maps } of catalog.games) console.log(id + ' (' + maps.length + (maps.length === 1 ? ' map)' : ' maps)'))
    console.log('On this computer only\n  ' + launch)
    console.log('On a trusted local network\n  ' + launch + ' --lan')
  } catch (error) {
    if (dirname(work) === parent && await realpath(work) === work) {
      await rm(work, { recursive: true, force: true, maxRetries: 3 })
    }
    throw error
  }
}

pack().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
