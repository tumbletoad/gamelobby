import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { publisherDirectory } from '../../relay/directory/publisher'
import { listenDirectory } from '../../relay/directory/service'
import { createDirectoryReader } from '../../server/directory'

// A child plays exactly one role. Only the directory and its hosts receive temporary approvals.
const [setup] = await once(process, 'message')
const { catalog, origin } = setup
if (setup.role === 'directory') {
  const owners = new Map<string, AbortController>()
  for (const token of setup.approvals) owners.set(token, new AbortController())
  const directory = await listenDirectory({
    catalog, publishers: true, approve: token => owners.get(token)?.signal
  })
  process.once('disconnect', directory.close)
  process.on('message', token => owners.get(String(token))?.abort())
  process.send!(directory.origin)
} else if (setup.role === 'reader') {
  const reader = createServer(createDirectoryReader({ origin, catalog }))
  reader.listen(0, '127.0.0.1')
  await once(reader, 'listening')
  process.once('disconnect', () => { reader.close(); reader.closeAllConnections() })
  const bound = reader.address()
  assert(bound && typeof bound === 'object')
  process.send!('http://127.0.0.1:' + bound.port)
} else {
  assert.equal(setup.role, 'publisher')
  const directory = publisherDirectory({ catalog, origin, credential: () => setup.key })
  const owner = new AbortController()
  process.once('disconnect', () => owner.abort())
  const lease = await directory.connect(owner.signal, setup.initial, owner.signal)
  assert(lease && await lease.announce(setup.initial))
  process.send!(lease.id)
}
