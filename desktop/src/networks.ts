import type { LanNetwork } from '../../shared/addresses.ts'
import type { Sharing } from '../bridge.ts'

/** The networks a host can choose between, one address for each. A virtual adapter counts when there is no ordinary network: it can be the only way out. */
export function choices(networks: LanNetwork[]): LanNetwork[] {
  const ordinary = networks.some(network => network.kind === 'network')
  const seen = new Set<string>()
  return networks.filter(({ kind, subnet }) => {
    if (ordinary && kind === 'virtual' || seen.has(subnet)) return false
    return seen.add(subnet)
  })
}

/** What an invitation can say. Bound to one address, sharing answers on no other. */
export function reach(host: string, all: LanNetwork[]): Pick<Sharing, 'addresses' | 'networks'> {
  if (host !== '0.0.0.0' && host !== '::') return { addresses: [host.includes(':') ? `[${host}]` : host] }
  const networks = choices(all)
  return { addresses: all.map(network => network.address), ...networks.length > 1 && { networks } }
}
