import { readFile } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'

parentPort.postMessage('worker read ' + (await readFile(new URL('site/app.js', import.meta.url))).length + ' bytes')
