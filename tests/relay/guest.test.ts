import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { after, before, beforeEach, mock } from 'node:test'
import { inspect } from 'node:util'
import { build } from 'esbuild'
import { envelopeLimit, paired, parseGuest, parseInvite, type AdmissionReply } from '../../relay/wire'
import { redeem as unstamped, type Admission } from '../../web/network/internet'

type Answer = (signal: AbortSignal) => Response | Promise<Response>

const origin = 'https://play.example'
const revision = 'r'.repeat(64)
// Exercise the same build-time stamp as a staged app without adding a runtime override.
const bundle = await build({
  entryPoints: ['web/network/internet.ts'], bundle: true, write: false, format: 'esm', platform: 'browser',
  define: { __GAMELOBBY_REVISION__: JSON.stringify(revision) }
})
const source = Buffer.from(bundle.outputFiles[0].contents).toString('base64')
const { redeem, guestRoute }: typeof import('../../web/network/internet') = await import('data:text/javascript;base64,' + source)
const offline = { ok: false, reason: 'offline' }
const random = () => randomBytes(32).toString('base64url')
const requests: Request[] = []
let answer: Answer

function admitted(): Extract<AdmissionReply, { ok: true }> {
  return { ok: true, code: 'ABCD2345', revision, ticket: random(), key: random() }
}

function openPage(origin: string) {
  Object.assign(globalThis, { location: { origin } })
}

async function admit() {
  answer = () => Response.json(admitted())
  const result = await redeem(random())
  assert.ok(result.ok)
  return result.admission
}

// Nothing here reaches a network. Request still applies the platform's own rules to the options.
before(() => {
  mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init))
    return answer(init.signal!)
  })
})
beforeEach(() => {
  requests.length = 0
  openPage(origin)
})
after(() => {
  mock.restoreAll()
  Reflect.deleteProperty(globalThis, 'location')
})

test('an invitation becomes one route with its credentials out of sight', async () => {
  const capability = random()
  const grant = admitted()
  answer = () => Response.json(grant)
  const result = await redeem(capability)
  assert.ok(result.ok)
  assert.equal(result.code, grant.code)

  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.method, 'POST')
  assert.equal(request.url, origin + '/admit')
  assert.deepEqual([...request.headers], [['content-type', 'application/json']])
  assert.deepEqual(parseInvite(await request.text()), { invite: capability, revision })
  // A followed redirect could carry the capability to another address.
  assert.equal(request.redirect, 'error')
  // The page sends no referrer. Any other mode would then hide the origin that the operator checks.
  assert.equal(request.mode, 'cors')

  const visible = inspect(result, { showHidden: true, depth: null }) + JSON.stringify(result)
  for (const hidden of [capability, grant.ticket, grant.key, revision]) assert.ok(!visible.includes(hidden))

  const route = guestRoute(result.admission, revision)
  assert.ok(route)
  assert.equal(route.url, `wss://play.example/guest?revision=${revision}`)
  assert.deepEqual(parseGuest(route.hello(false)), { type: 'ticket', ticket: grant.ticket })
  assert.throws(() => route.hello(false), error => !inspect(error).includes(grant.ticket))
  for (let i = 0; i < 2; i++) assert.deepEqual(parseGuest(route.hello(true)), { type: 'resume', key: grant.key })
  assert.equal(guestRoute(result.admission, revision), undefined)
})

test('only the exact text pairs a route', async () => {
  const route = guestRoute(await admit(), revision)!
  assert.equal(route.paired(paired), true)
  for (const data of [paired + ' ', '{"type": "paired"}', '{"type":"paired","x":1}', '', undefined, null, { type: 'paired' },
    new String(paired), new TextEncoder().encode(paired).buffer]) assert.equal(route.paired(data), false)
})

test('another build, a copy or a forged handle gets no route', async () => {
  const admission = await admit()
  assert.equal(guestRoute(admission, 's'.repeat(64)), undefined)
  for (const forged of [structuredClone(admission), {}, { origin, revision, ticket: random(), key: random() }, null, undefined]) {
    assert.equal(guestRoute(forged as Admission, revision), undefined)
  }
  assert.ok(guestRoute(admission, revision))
})

test('a guest without a release stamp never submits an invitation', async () => {
  answer = () => Response.json(admitted())
  assert.deepEqual(await unstamped(random()), offline)
  assert.equal(requests.length, 0)
})

test('a documented refusal keeps its reason at any status', async () => {
  for (const [reason, status] of [['used', 410], ['expired', 404], ['offline', 503], ['version', 409], ['busy', 429], ['busy', 200]] as const) {
    answer = () => Response.json({ ok: false, reason }, { status })
    assert.deepEqual(await redeem(random()), { ok: false, reason })
  }
})

test('any other answer is offline', async () => {
  const grant = admitted()
  const { key: _key, ...partial } = grant
  const answers: Answer[] = [
    () => Response.json({ ...grant, revision: 's'.repeat(64) }),
    () => Response.json(grant, { status: 201 }),
    () => Response.json(grant, { status: 500 }),
    ...[partial, { ...grant, extra: 1 }, { ...grant, ticket: 'short' }, { ...grant, code: 'abcd2345' },
      { ...grant, revision: '../' + 'r'.repeat(61) }, [grant], null, { ok: false, reason: 'secret detail' },
      { ok: false, reason: 'used', detail: 'x' }].map(value => () => Response.json(value)),
    () => new Response('<h1>Bad gateway</h1>', { status: 502 }),
    () => new Response(null, { status: 204 }),
    () => new Response(JSON.stringify(grant).slice(0, -1)),
    () => new Response(JSON.stringify(grant).padEnd(envelopeLimit + 1)),
    () => new Response(new ReadableStream({ pull(body) { body.error(new TypeError('terminated')) } })),
    () => { throw new TypeError(`Failed to fetch ${origin}`) }
  ]
  for (const [i, next] of answers.entries()) {
    answer = next
    assert.deepEqual(await redeem(random()), offline, `answer ${i}`)
  }
  assert.equal(requests.length, answers.length)
})

test('an endless answer is cut off', async () => {
  let sent = 0
  let canceled = false
  answer = () => new Response(new ReadableStream({
    pull(body) { body.enqueue(new Uint8Array(256).fill(32)); sent += 256 },
    cancel() { canceled = true }
  }))
  assert.deepEqual(await redeem(random()), offline)
  assert.ok(canceled && sent <= 2 * envelopeLimit)
})

test('a silent operator does not hold the page', async t => {
  // The real limit is seconds. Note what was asked for and end it at once.
  const limits: number[] = []
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms)
    const limit = new AbortController()
    setTimeout(() => limit.abort(new DOMException('Timed out', 'TimeoutError')), 5)
    return limit.signal
  })
  const never = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  const stalled: Answer[] = [never, signal => new Response(new ReadableStream({ pull: () => never(signal) }))]
  for (answer of stalled) assert.deepEqual(await redeem(random()), offline)
  assert.equal(limits.length, 2)
  assert.ok(limits.every(ms => ms > 0 && ms <= 10_000))
})

test('a malformed capability or a page without HTTPS sends nothing', async () => {
  for (const capability of ['', 'a'.repeat(42), 'a'.repeat(44), random() + '\n', '../'.padEnd(43, 'a'), undefined as unknown as string]) {
    assert.deepEqual(await redeem(capability), { ok: false, reason: 'expired' })
  }
  for (const page of ['http://127.0.0.1:4200', 'null', 'file://', 'app://lobby']) {
    openPage(page)
    assert.deepEqual(await redeem(random()), offline)
  }
  assert.equal(requests.length, 0)
})
