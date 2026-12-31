import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { validateGame } from './manifest.ts'

// Copy only the starter's sources. An author's example folder can also hold
// installed tools, previous exports, experiments and local settings.
const sources = [
  'authority.test.mjs', 'build.mjs', 'tsconfig.json',
  'src/authority.ts', 'src/core.ts', 'src/draw.ts', 'src/protocol.ts',
  'src/athlete.ts', 'src/hud.ts', 'src/shapes.ts',
  'art/cover.png', 'art/pitch.png', 'art/court.png',
  'maps/pitch/layout.json', 'maps/pitch/view.ts',
  'maps/court/layout.json', 'maps/court/view.ts'
]

export async function createGame(lobby: string, id: string) {
  const example = join(lobby, 'examples', 'first-touch')
  const template = (file: string) => readFile(join(example, file), 'utf8')
  const name = id.split('-').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ')
  const sdk = '../' + basename(lobby) + '/sdk'
  const game = JSON.parse(await template('game.json'))
  Object.assign(game, { id, name, $schema: sdk + '/game.schema.json' })
  validateGame(game)
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) throw new Error('Choose a portable folder name.')
  if (['first-touch', 'arena', 'gamelobby-sdk'].includes(id)) throw new Error('Choose a distinct name for your game.')

  // Keep the example's locked tools and integrity values. Only the project
  // name and the relative link to the same SDK change.
  const pkg = JSON.parse(await template('package.json'))
  const lock = JSON.parse(await template('package-lock.json'))
  const packages = lock.packages
  const link = packages['node_modules/gamelobby-sdk']
  const old = link.resolved
  pkg.name = lock.name = packages[''].name = id
  pkg.dependencies['gamelobby-sdk'] = packages[''].dependencies['gamelobby-sdk'] = 'file:' + sdk
  link.resolved = sdk
  packages[sdk] = packages[old]
  delete packages[old]

  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
  const files = new Map<string, string | Buffer>()
  for (const file of sources) files.set(file, await readFile(join(example, file)))
  files.set('game.json', json(game))
  files.set('package.json', json(pkg))
  files.set('package-lock.json', json(lock))
  files.set('src/index.html', (await template('src/index.html')).replaceAll('First Touch', name))
  files.set('README.md', (await readFile(join(lobby, 'scripts', 'starter.md'), 'utf8'))
    .replaceAll('GAME_NAME', name).replaceAll('GAME_ID', id)
    .replaceAll('LOBBY_PATH', '../' + encodeURIComponent(basename(lobby)).replaceAll('(', '%28').replaceAll(')', '%29')))
  files.set('LICENSE', await readFile(join(lobby, 'LICENSE')))
  files.set('.gitignore', 'node_modules/\ndist/\n.audit/\n.env*\n*.log\n.DS_Store\nThumbs.db\n')

  // Reserve exactly one new sibling. Even an empty existing directory belongs to its owner.
  const target = join(dirname(lobby), id)
  try {
    await mkdir(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Already exists. Choose another game ID. ' + target)
    throw error
  }
  for (const [path, data] of files) {
    const file = join(target, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data, { flag: 'wx' })
  }
  return target
}
