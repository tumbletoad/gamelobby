import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/**
 * Compile the real desktop utility with this test's public certificate pinned
 * only on publisher sockets. The packaged entry and the OS trust store stay intact.
 * Pass a private staging directory containing the matching worker, game and site.
 */
export async function utilityForTest(root: string, certificate: Buffer) {
  const path = join(root, 'test-utility.mjs')
  const licence = await readFile('node_modules/ws/LICENSE', 'utf8')
  let wired = false
  const bundle = await build({
    bundle: true, minify: true, legalComments: 'eof', format: 'esm', platform: 'node', target: 'node22',
    entryPoints: ['server/main.ts'], write: false,
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    banner: { js: '/*\n' + licence + '\n*/\n' +
      "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n" +
      "if (process.env.HOST !== '127.0.0.1') throw Error('Expected a loopback test')" },
    plugins: [{
      name: 'loopback-test',
      setup(context) {
        context.onResolve({ filter: /^\.\.\/relay\/publisher(?:\.ts)?$/ }, args => {
          if (args.importer === resolve('server/main.ts')) return { path: args.path, namespace: 'test' }
        })
        context.onLoad({ filter: /.*/, namespace: 'test' }, () => {
          wired = true
          return {
            resolveDir: resolve('.'),
            contents: `import { createPublisher as publish } from './relay/publisher.ts'
              export function createPublisher(rooms, revision, report) {
                const publisher = publish(rooms, revision, report, { ca: Buffer.from('${certificate.toString('base64')}', 'base64') })
                return { ...publisher, receive(data) {
                  if (data?.type === 'internet-setup' && !data.origin?.startsWith('https://127.0.0.1:')) {
                    throw Error('Expected a loopback operator')
                  }
                  publisher.receive(data)
                } }
              }`
          }
        })
      }
    }]
  })
  if (!wired) throw new Error('The desktop utility does not yet include the publisher')
  await writeFile(path, bundle.outputFiles[0].contents, { flag: 'wx' })
  return path
}
