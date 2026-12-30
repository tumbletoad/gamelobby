import { build } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

const shared = { bundle: true, minify: true, legalComments: 'eof' }
await Promise.all([
  build({ ...shared, entryPoints: ['web/main.ts'], outfile: 'dist/app.js', target: 'es2022', format: 'esm' }),
  build({ ...shared, entryPoints: ['server/main.ts'], outfile: 'dist/server.mjs', platform: 'node',
    format: 'esm', packages: 'external', target: 'node22' })
])
const arena = new URL('../../gamelobby-arena/', import.meta.url)
const game = JSON.parse(await readFile(new URL('game.json', arena), 'utf8'))
if (game.id !== 'arena' || game.protocolVersion !== 1 || game.entryPoint !== 'index.html') {
  throw new Error('Expected the Arena protocol v1 build')
}
await mkdir('dist/arena', { recursive: true })
for (const name of ['index.html', 'game.js']) {
  await copyFile(new URL('dist/' + name, arena), 'dist/arena/' + name)
}
const html = await readFile('web/index.html', 'utf8')
await writeFile('dist/index.html', html.replace('data-arena="false"', 'data-arena="true"'))
