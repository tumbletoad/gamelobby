import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lanNetworks } from '../../shared/addresses.ts'
import { createHandover, parseInvite, revision } from '../src/invite.ts'
import { choices, reach } from '../src/networks.ts'
import { firstSize, isBar, placement } from '../src/placement.ts'

test('reads an invitation', () => {
  assert.deepEqual(parseInvite(' http://192.168.1.20:4200/#join=ABCDEFGH\n'), { origin: 'http://192.168.1.20:4200', code: 'ABCDEFGH' })
  assert.deepEqual(parseInvite('https://play.example/#join=abcd2345'), { origin: 'https://play.example', code: 'ABCD2345' })
  assert.deepEqual(parseInvite('http://[fd00::1]:4200/#join=ABCDEFGH'), { origin: 'http://[fd00::1]:4200', code: 'ABCDEFGH' })
})

test('hands only the offered invitation to the browser, and says when none opened', async () => {
  const opened = []
  let fail = false
  const browser = createHandover(async link => { opened.push(link); if (fail) throw new Error('No application is associated.') })
  assert.equal(await browser.open('https://example.com/'), false)
  browser.offer(parseInvite(' HTTP://Play.Example:80/#join=abcd2345\n'))
  assert.equal(await browser.open('https://example.com/'), true)
  fail = true
  assert.equal(await browser.open(), false)
  browser.offer(null)
  assert.equal(await browser.open(), false)
  assert.deepEqual(opened, ['http://play.example/#join=ABCD2345', 'http://play.example/#join=ABCD2345'])
})

test('reads the revision of a lobby with any number of games, and of an older one', async () => {
  const asked = []
  const host = files => async url => {
    const path = new URL(url).pathname
    asked.push(path)
    return Object.hasOwn(files, path) ? new Response(files[path]) : new Response(null, { status: 404 })
  }
  const catalog = size => JSON.stringify({ games: 'x'.repeat(size), revision: 'one' })
  assert.equal(await revision('http://host', host({ '/revision.json': '{"revision":"one"}', '/catalog.json': catalog(2_000_000) })), 'one')
  assert.deepEqual(asked, ['/revision.json'])
  assert.equal(await revision('http://host', host({ '/catalog.json': catalog(900_000) })), 'one')
  assert.equal(await revision('http://host', host({ '/catalog.json': catalog(1_000_000) })), null)
  assert.equal(await revision('http://host', host({ '/revision.json': catalog(1000), '/catalog.json': catalog(10) })), null)
  assert.equal(await revision('http://host', host({})), null)
})

test('stops reading an error response before trying an older lobby', async () => {
  const events = []
  const host = status => async url => {
    const path = new URL(url).pathname
    events.push(path)
    if (path === '/catalog.json') return Response.json({ revision: 'one' })
    return new Response(new ReadableStream({ cancel() { events.push('cancel') } }), { status })
  }
  assert.equal(await revision('http://host', host(404)), 'one')
  assert.deepEqual(events, ['/revision.json', 'cancel', '/catalog.json'])
  events.length = 0
  assert.equal(await revision('http://host', host(503)), null)
  assert.deepEqual(events, ['/revision.json', 'cancel'])
})

test('refuses anything else', () => {
  for (const text of [
    '', 'ABCDEFGH', '192.168.1.20:4200/#join=ABCDEFGH', 'ftp://host/#join=ABCDEFGH', 'file:///c:/#join=ABCDEFGH',
    'javascript:alert(1)#join=ABCDEFGH', 'ws://host/#join=ABCDEFGH', 'http://user@host/#join=ABCDEFGH', 'http://user:pw@host/#join=ABCDEFGH',
    'http://host/', 'http://host/#join=', 'http://host/#join=ABCDEFG', 'http://host/#join=ABCDEFGHI', 'http://host/#join=ABCD-FGH',
    'http://host/#join=ABCDEFGH&x=1', 'http://host/play/#join=ABCDEFGH', 'http://host/?a=1#join=ABCDEFGH',
    'http://host:0/#join=ABCDEFGH', 'http://host:99999/#join=ABCDEFGH', 'http://0.0.0.0:4200/#join=ABCDEFGH',
    'http://a b/#join=ABCDEFGH', 'see http://host/#join=ABCDEFGH', 'http://host/#join=ABCDEFGH' + ' '.repeat(600)
  ]) assert.equal(parseInvite(text), null, text)
})

test('ranks real private networks before virtual adapters', () => {
  const at = (address, mac = '9c:6b:00:11:22:33', internal = false) => ({ address, mac, internal, family: 'IPv4' })
  assert.deepEqual(lanNetworks({
    'vEthernet (WSL)': [at('172.28.0.1', '00:15:5d:aa:bb:cc')],
    'Docker NAT': [at('192.168.65.1', '02:42:aa:bb:cc:dd')],
    Tailscale: [at('100.101.102.103', '00:00:00:00:00:00')],
    'Loopback Pseudo-Interface 1': [at('127.0.0.1', '00:00:00:00:00:00', true)],
    'Ethernet 3': [at('169.254.10.1')],
    Office: [at('10.0.0.8'), { address: 'fe80::1', mac: '9c:6b:00:11:22:33', internal: false, family: 'IPv6' }],
    'Wi-Fi': [at('192.168.1.20')]
  }).map(network => network.address), ['192.168.1.20', '10.0.0.8', '100.101.102.103', '192.168.65.1', '172.28.0.1'])
})

test('offers one address for each network, and a virtual adapter only when there is no ordinary network', () => {
  const at = (name, kind, address, subnet) => ({ name, kind, address, subnet })
  const wifi = at('Wi-Fi', 'network', '192.168.1.20', '192.168.1.0/24'), cable = at('Ethernet', 'network', '192.168.1.21', '192.168.1.0/24')
  const dock = at('Dock', 'network', '10.0.0.5', '10.0.0.0/8'), tail = at('Tailscale', 'vpn', '100.101.102.103', '100.101.102.103/32')
  const wsl = at('vEthernet (WSL)', 'virtual', '172.28.0.1', '172.28.0.0/20'), outside = at('vEthernet (External)', 'virtual', '192.168.1.30', '192.168.1.0/24')
  assert.deepEqual(choices([]), [])
  assert.deepEqual(choices([wifi, wsl]), [wifi])
  assert.deepEqual(choices([wifi, cable]), [wifi])
  assert.deepEqual(choices([wifi, cable, dock, tail, wsl]), [wifi, dock, tail])
  assert.deepEqual(choices([outside]), [outside])
  assert.deepEqual(choices([tail, outside, wsl]), [tail, outside, wsl], 'an external switch stays within reach behind a VPN')

  assert.deepEqual(reach('0.0.0.0', [wifi, cable, wsl]), { addresses: [wifi.address, cable.address, wsl.address] }, 'one network leaves nothing to choose')
  assert.deepEqual(reach('0.0.0.0', [wifi, tail]), { addresses: [wifi.address, tail.address], networks: [wifi, tail] })
  assert.deepEqual(reach(tail.address, [wifi, tail]), { addresses: [tail.address] }, 'nothing listens on the other addresses')
  assert.deepEqual(reach('fd00::1', [wifi]), { addresses: ['[fd00::1]'] })
})

test('restores a window only where it can be reached', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }, { x: 1920, y: 0, width: 1200, height: 1600 }]
  const saved = { x: 2000, y: 40, width: 900, height: 700 }
  assert.deepEqual(placement(saved, screens), saved)
  assert.deepEqual(placement(saved, screens.slice(0, 1)), { width: 900, height: 700 })
  assert.deepEqual(placement({ x: 10, y: 10, width: 50, height: 50 }, screens), { x: 10, y: 10, width: 720, height: 540 })
  assert.deepEqual(placement({ x: 100, y: -500, width: 900, height: 700 }, screens), { width: 900, height: 700 })
  for (const broken of [undefined, null, 'x', { x: 1 }, { x: 1.5, y: 0, width: 900, height: 700 }]) {
    assert.deepEqual(placement(broken, screens), { width: 1200, height: 800 })
  }
})

test('opens the first window as large as the screen asks, and never larger than it', () => {
  const size = { width: 1200, height: 800 }
  assert.deepEqual(firstSize(size, { width: 1366, height: 768 }), { width: 1200, height: 768 })
  assert.deepEqual(firstSize(size, { width: 3840, height: 1600 }), { width: 1620, height: 1080 })
  for (const [width, height] of [[1920, 1080], [1200, 1600], [2560, 1440], [3840, 2160]]) {
    const first = firstSize(size, { width, height })
    assert(first.height < height && first.width <= width, `${width} x ${height}`)
  }
})

test('takes only a height that the bar of the page can have', () => {
  for (const good of [36, 48, 64, 96]) assert(isBar(good))
  for (const bad of [35, 97, 48.5, '48', NaN, null, undefined]) assert(!isBar(bad))
})
