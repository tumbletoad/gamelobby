import { build } from 'esbuild'
import { cp, mkdir, readFile, rm } from 'node:fs/promises'
import { beginGameBuild } from 'gamelobby-sdk/build'

const finish = await beginGameBuild()
const { maps } = JSON.parse(await readFile('game.json', 'utf8'))
await rm('dist', { recursive: true, force: true })
await mkdir('dist')

// The browser loads the core and one map. Each is a classic script.
const browser = { bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2022' }
await build({ ...browser, entryPoints: ['src/core.ts'], outfile: 'dist/core.js' })
for (const { id, teams } of maps) {
  // Give each view only its own teams. Editing one map leaves the other cached.
  await build({ ...browser, entryPoints: [`maps/${id}/view.ts`], outfile: `dist/maps/${id}.js`,
    define: { MAP_TEAMS: JSON.stringify(teams) } })
  await cp(`maps/${id}/layout.json`, `dist/maps/${id}/layout.json`)
}

// The host's computer runs the rules in Node.
await build({ entryPoints: ['src/authority.ts'], outfile: 'dist/authority.mjs',
  bundle: true, format: 'esm', platform: 'node', target: 'node22' })

await cp('src/index.html', 'dist/index.html')
await cp('art', 'dist/art', { recursive: true })
await finish('dist')
