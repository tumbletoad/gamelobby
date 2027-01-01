import test from 'node:test'
import assert from 'node:assert/strict'
import type { NetworkInterfaceInfo } from 'node:os'
import { lanNetworks } from '../../shared/addresses'
import { startupMessage } from '../../server/startup'

function at(address: string, changes: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo {
  return {
    address, family: 'IPv4', netmask: '255.255.255.0', internal: false,
    mac: '9c:6b:00:11:22:33', cidr: address + '/24', ...changes
  } as NetworkInterfaceInfo
}

const example = {
  'vEthernet (WSL)': [at('172.21.16.1')],
  'vEthernet (Default Switch)': [at('192.168.9.1')],
  'Wi-Fi': [at('10.0.0.3')],
  'Loopback': [at('127.0.0.1', { internal: true })]
}

test('show the LAN host which link to open before copying an invitation', () => {
  const output = startupMessage('0.0.0.0', 8123, example)
  assert.ok(output.includes('copy') && output.includes('party link'))
  assert.match(output, /Wi-Fi.*http:\/\/10\.0\.0\.3:8123\//)
  assert.match(output, /vEthernet \(WSL\).*http:\/\/172\.21\.16\.1:8123\//)
  assert.match(output, /vEthernet \(Default Switch\).*http:\/\/192\.168\.9\.1:8123\//)
  assert.ok(output.indexOf('Wi-Fi') < output.indexOf('Virtual'))
  assert.ok(output.indexOf('Virtual') < output.indexOf('vEthernet'))
  assert.doesNotMatch(output, /127\.0\.0\.1|9c:6b/)
})

test('an explicit bind only prints the listening address, including bracketed IPv6', () => {
  assert.equal(startupMessage('127.0.0.1', 1234, example), 'GameLobby  http://127.0.0.1:1234/')
  assert.equal(startupMessage('10.0.0.3', 1234, example), 'GameLobby  http://10.0.0.3:1234/')
  assert.equal(startupMessage('::1', 1234, example), 'GameLobby  http://[::1]:1234/')
})

test('keep tunnels available, skip unusable links, and group adapters by subnet', () => {
  const mixed = {
    Tailscale: [at('100.100.101.51', { mac: '00:00:00:00:00:00' })],
    vmnet8: [at('10.0.0.2')],
    office: [at('172.24.29.2', { cidr: '172.24.29.2/20', netmask: '255.255.240.0' })],
    Ethernet: [at('172.24.17.10', { cidr: '172.24.17.10/20', netmask: '255.255.240.0' })],
    unplugged: [at('169.254.1.1')],
    unknown: undefined,
    v6: [at('::1', { family: 'IPv6' })]
  }
  assert.deepEqual(lanNetworks(mixed).map(n => [n.kind, n.name, n.subnet]), [
    ['network', 'office', '172.24.16.0/20'],
    ['network', 'Ethernet', '172.24.16.0/20'],
    ['vpn', 'Tailscale', '100.100.101.0/24'],
    ['virtual', 'vmnet8', '10.0.0.0/24']
  ])
  assert.match(startupMessage('0.0.0.0', 5432, mixed), /VPN.*\n.*Tailscale.*100\.100\.101\.51:5432/)
})

test('do not promise a LAN when a laptop is offline or show a name as terminal controls', () => {
  const output = startupMessage('0.0.0.0', 5432, { lo: example.Loopback })
  assert.match(output, /No LAN address/)
  assert.match(output, /http:\/\/127\.0\.0\.1:5432\//)
  const virtual = startupMessage('0.0.0.0', 8123, {
    'vEthernet \n\u001b[0m\u202e': [at('10.1.2.3', { cidr: null })]
  })
  assert.doesNotMatch(virtual, /\u001b|\u202e/)
  assert.match(virtual, /vEthernet.*http:\/\/10\.1\.2\.3:8123\//)
  assert.equal(lanNetworks({ en0: [at('10.1.2.3', { cidr: null })] })[0].subnet, '10.1.2.3')
})
