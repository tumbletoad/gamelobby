import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { record } from '../shared/protocol'
import { SetupError } from './service'

const names = ['origin', 'bind', 'key', 'certificateFile', 'privateKeyFile'] as const

/** An error from the system or the JSON parser can quote a path or a secret, so none is passed on. */
async function readSmall(file: string, label: string) {
  try {
    const info = await stat(file)
    if (isAbsolute(file) && info.isFile() && info.size <= 64 * 1024) return await readFile(file)
  } catch {
    // Reported below.
  }
  throw new SetupError(`Cannot read the ${label}. Use an absolute path to a small file.`)
}

/** Reads the one settings file that the operator names. There are no defaults. */
export async function readSettings(file: string) {
  const text = (await readSmall(file, 'settings file')).toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // Reported below.
  }
  if (!record(value) || Object.keys(value).length !== names.length || !names.every(name => typeof value[name] === 'string')) {
    throw new SetupError(`The settings file must be JSON with exactly these texts: ${names.join(', ')}.`)
  }
  const { origin, bind, key, certificateFile, privateKeyFile } = value as Record<typeof names[number], string>
  if (URL.parse(origin)?.port === '0') throw new SetupError('The origin needs a fixed port.')
  return {
    origin, bind, key,
    certificate: await readSmall(certificateFile, 'certificate file'),
    privateKey: await readSmall(privateKeyFile, 'private key file')
  }
}
