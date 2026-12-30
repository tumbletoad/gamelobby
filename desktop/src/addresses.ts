import type { NetworkInterfaceInfo } from 'node:os'

const virtualName = /vethernet|wsl|hyper-v|virtualbox|vmware|vmnet|docker|^br-|^veth|virbr|^utun|^tun|^tap|^wg|^ppp|vpn|wireguard|tailscale|zerotier|hamachi|bluetooth/i
// Hyper-V, Docker, VirtualBox and VMware assign these prefixes. Tunnels have no address at all.
const virtualMac = /^(00:15:5d|02:42|0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:00:00:00:00:00)/i

function rank(name: string, { address, mac }: NetworkInterfaceInfo): number {
  const range = [/^192\.168\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./].findIndex(r => r.test(address))
  return (virtualName.test(name) || virtualMac.test(mac) ? 10 : 0) + (range < 0 ? 3 : range)
}

/** IPv4 addresses a friend could try, most likely first. */
export function lanAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  return Object.entries(interfaces)
    .flatMap(([name, list]) => (list ?? []).map(info => ({ info, rank: rank(name, info) })))
    .filter(({ info }) => info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.'))
    .sort((a, b) => a.rank - b.rank)
    .map(({ info }) => info.address)
}
