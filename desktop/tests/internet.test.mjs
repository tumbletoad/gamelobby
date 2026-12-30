import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createInternet, readPublisher, readSetup } from '../src/internet.ts'

const origin = 'https://relay.example'
const key = 'k'.repeat(43)
const link = origin + '/#guest=' + 'c'.repeat(43)
const publisher = { code: 'ABCD2345', playerId: '0b9c1f3e-5a63-4d0e-9c0f-3d1f5c1f2a77' }
const open = { state: 'on', error: null, links: [], until: 1, guests: [] }

function start() {
  const posted = [], states = [], written = []
  const internet = createInternet({ origin, key }, {
    post: message => posted.push(message), changed: state => states.push(state), write: text => written.push(text)
  })
  return { internet, posted, states, written }
}

test('only a complete setup for a plain https origin counts', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'gamelobby-internet-'))
  const file = join(folder, 'internet.json')
  try {
    assert.equal(readSetup(file), null)
    for (const bad of ['', 'null', '[]', '{}', ...[
      { origin }, { key }, { origin, key: key + 'k' }, { origin, key: 'é'.repeat(43) }, { origin: 'http://relay.example', key },
      { origin: origin + '/', key }, { origin: origin + '/a', key }, { origin: 'https://a:b@relay.example', key },
      { origin: 'https://RELAY.example', key }, { origin: origin + ':443', key }, { origin: 'relay.example', key }, { origin: 1, key }
    ].map(value => JSON.stringify(value))]) {
      await writeFile(file, bad)
      assert.equal(readSetup(file), null, bad)
    }
    await writeFile(file, JSON.stringify({ origin: origin + ':8443', key, note: 'mine' }))
    assert.deepEqual(readSetup(file), { origin: origin + ':8443', key })
  } finally {
    await rm(folder, { recursive: true })
  }
})

test('only a whole party passes from the page to the server', () => {
  assert.equal(readPublisher(null), null)
  assert.deepEqual(readPublisher({ ...publisher, origin: 'https://elsewhere.example' }), publisher)
  for (const bad of [undefined, 1, 'x', {}, [], { ...publisher, code: 'abcd2345' }, { ...publisher, code: 'ABCD2345\n' },
    { ...publisher, code: '00000000' }, { ...publisher, playerId: '-'.repeat(36) }, { ...publisher, playerId: '../x' }, { ...publisher, playerId: undefined }]) {
    assert.throws(() => readPublisher(bad), TypeError)
  }
})

test('the page sees the state but never a key or a link', async () => {
  const { internet, posted, states, written } = start()
  internet.started()
  assert.match(internet.localKey, /^[\w-]{43}$/)
  assert.notEqual(internet.localKey, start().internet.localKey, 'each run has its own')
  assert.deepEqual(posted, [{ type: 'internet-setup', origin, key, localKey: internet.localKey }])
  assert.equal(internet.set(publisher).state, 'connecting')
  assert.deepEqual(posted.at(-1), { type: 'internet-open', ...publisher })
  internet.received({ type: 'internet-state', state: open })
  const copying = internet.copy()
  internet.received({ type: 'internet-link', id: posted.at(-1).id, link })
  assert.equal(await copying, 'copied')
  assert.deepEqual(written, [link])
  assert.equal(states.at(-1).operator, 'relay.example')
  assert.doesNotMatch(JSON.stringify(states), /k{43}|c{43}/)
  assert.ok(!JSON.stringify(states).includes(internet.localKey))
})

test('a link that is refused, foreign or already revoked never reaches the clipboard', async () => {
  const { internet, posted, written } = start()
  assert.equal(await internet.copy(), 'unreachable')
  assert.deepEqual(posted, [])
  internet.set(publisher)
  internet.received({ type: 'internet-state', state: open })
  const answers = [[{ link: null, error: 'busy' }, 'busy'], [{ link: null }, 'unreachable'],
    [{ link: link.replace('relay', 'other') }, 'unreachable'], [{ link: link + 'x' }, 'unreachable']]
  for (const [answer, expected] of answers) {
    const copying = internet.copy()
    internet.received({ type: 'internet-link', id: posted.at(-1).id, ...answer })
    assert.equal(await copying, expected)
  }
  const copying = internet.copy()
  const { id } = posted.at(-1)
  internet.set(null)
  internet.received({ type: 'internet-link', id, link })
  assert.equal(await copying, 'unreachable')
  assert.deepEqual(written, [])
})

test('answers from before a stop open nothing and copy nothing', async () => {
  const { internet, posted, states, written } = start()
  internet.set(publisher)
  internet.received({ type: 'internet-state', state: open })
  const copying = internet.copy()
  const { id } = posted.at(-1)
  internet.set(null)
  internet.received({ type: 'internet-state', state: open })
  internet.received({ type: 'internet-link', id, link })
  assert.equal(await copying, 'unreachable')
  assert.equal(internet.state().state, 'off')
  // Another party opens before the last answers for the first one arrive.
  internet.set({ ...publisher, code: 'WXYZ2345' })
  internet.received({ type: 'internet-link', id, link })
  internet.received({ type: 'internet-state', state: { ...open, state: 'off' } })
  internet.received({ type: 'internet-state', state: open })
  assert.equal(internet.state().state, 'on')
  assert.deepEqual(states.map(({ state }) => state), ['connecting', 'on', 'off', 'connecting', 'off', 'on'])
  assert.deepEqual(written, [])
  // The page can go while an answer to the stop makes it look closed already.
  internet.received({ type: 'internet-state', state: { ...open, state: 'off' } })
  internet.set(null)
  assert.deepEqual(posted.at(-1), { type: 'internet-close' })
})

test('renewing never opens anything', () => {
  const { internet, posted } = start()
  internet.renew()
  internet.set(publisher)
  internet.renew()
  assert.deepEqual(posted.map(message => message.type), ['internet-open'])
  internet.received({ type: 'internet-state', state: open })
  internet.renew()
  assert.deepEqual(posted.splice(0).map(message => message.type), ['internet-open', 'internet-renew'])
  internet.set(null)
  internet.renew()
  assert.deepEqual(posted, [{ type: 'internet-close' }])
})

test('stopping always works and a new server starts closed', async () => {
  const { internet, posted } = start()
  internet.set(null)
  assert.deepEqual(posted, [])
  internet.set(publisher)
  assert.equal(internet.set(null).state, 'off')
  assert.deepEqual(posted.at(-1), { type: 'internet-close' })
  internet.set(publisher)
  internet.received({ type: 'internet-state', state: open })
  const copying = internet.copy()
  internet.started()
  assert.equal(await copying, 'unreachable')
  internet.received({ type: 'internet-state', state: open })
  assert.deepEqual([internet.state().state, internet.state().error], ['off', 'unreachable'])
  assert.deepEqual(posted.at(-1), { type: 'internet-setup', origin, key, localKey: internet.localKey }, 'the page keeps its mark')
})
