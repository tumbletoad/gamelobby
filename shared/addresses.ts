import type { NetworkInterfaceInfo } from 'node:os'

export type LanNetwork = {
  address: string
  name: string
  kind: 'network' | 'vpn' | 'virtual'
  subnet: string
}

const vpn = /^utun|^tun|^tap|^wg|^ppp|vpn|wireguard|tailscale|zerotier|hamachi/i
const virtual = /vethernet|wsl|hyper-v|virtualbox|vmware|vmnet|docker|^br-|^veth|virbr|bluetooth/i
const virtualMac = /^(00:15:5d|02:42|0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:00:00:00:00:00)/i

function rank({ kind, address }: LanNetwork) {
  const range = [/^192\.168\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./].findIndex(r => r.test(address))
  return { network: 0, vpn: 4, virtual: 8 }[kind] + (range < 0 ? 3 : range)
}

// A clue for choosing a link, never an access check. A virtual adapter can
// be the only route to a friend, for example when hosting inside a VM.
export function lanNetworks(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): LanNetwork[] {
  const networks: LanNetwork[] = []
  for (const [label, list] of Object.entries(interfaces)) {
    const name = label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
    for (const { family, internal, address, mac, cidr, netmask } of list ?? []) {
      if (family !== 'IPv4' || internal || address.startsWith('169.254.')) continue
      const kind = vpn.test(name) ? 'vpn' : virtual.test(name) || virtualMac.test(mac) ? 'virtual' : 'network'
      const mask = netmask?.split('.')
      const subnet = cidr && mask
        ? address.split('.').map((part, i) => Number(part) & Number(mask[i])).join('.') + cidr.slice(cidr.indexOf('/'))
        : address
      networks.push({ address, name, kind, subnet })
    }
  }
  return networks.sort((a, b) => rank(a) - rank(b))
}

export function lanAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>) {
  return lanNetworks(interfaces).map(network => network.address)
}
