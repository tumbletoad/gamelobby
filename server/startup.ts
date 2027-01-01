import { networkInterfaces } from 'node:os'
import { lanNetworks } from '../shared/addresses'

export function startupMessage(host: string, port: number, interfaces?: ReturnType<typeof networkInterfaces>) {
  const url = (address: string) => 'http://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port + '/'
  if (host !== '0.0.0.0') return 'GameLobby  ' + url(host)

  const networks = lanNetworks(interfaces ?? networkInterfaces())
  if (!networks.length) {
    return 'No LAN address found. Check your connection.\nThis computer only  ' + url('127.0.0.1')
  }
  const lines = ['Open the address for the network you share. Create a party and copy the party link.']
  const headings = { network: 'Local network', vpn: 'VPN or tunnel', virtual: 'Virtual adapters' }
  let previous
  for (const { kind, name, address } of networks) {
    if (kind !== previous) lines.push('', headings[kind])
    lines.push('  ' + name + '  ' + url(address))
    previous = kind
  }
  return lines.join('\n')
}
