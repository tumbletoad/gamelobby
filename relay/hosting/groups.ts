import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { WebSocket } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import type { Group, GroupRequest, StartGroup } from '../../server/room/visits'
import type { ServerListing } from '../../shared/directory'
import { budget } from '../operator-limits'
import { createProposal } from '../proposal/service'
import { sameDestination, type Guest } from './publication'
import type { createHosting, Permit } from './service'

type Hosting = ReturnType<typeof createHosting>
type Visitor = NonNullable<ReturnType<Hosting['visitor']>>

export interface Choice {
  server: ServerListing
  choice: 'play' | 'watch'
  name: string
}

interface Entry {
  signal: AbortSignal
  approve(visitor: Visitor, socket: WebSocket, password?: string): Promise<boolean>
  disconnect(): void
}

interface Route extends Choice {
  id: string
  request: number
  claim(joined: (guest: Guest) => void): Entry | undefined
  install(guest: Guest): void
  close(): void
}

export const problems = {
  gone: 'This server is no longer available.',
  changed: 'The server changed its game or rules. Check the listing again.',
  full: 'The server has too few places for this group.',
  reconnecting: 'The server host is reconnecting. Try again shortly.',
  refused: 'The server could not admit everyone. Check access and try again.',
  closed: 'The proposal has ended.',
  leader: 'Only the party leader can do that.',
  waiting: 'Wait for everyone to answer.',
  access: 'Everyone going needs to finish the access check.',
  empty: 'Nobody chose to visit this server.'
}

/** Private party actors and public visitor sockets meet only at this trusted operator. */
export function createGroups(catalog: Catalog, hosting: Hosting) {
  const tickets = new Map<string, Route>()
  const groups = new Set<Group>()
  const allowed = budget(8, 64)
  let stopped = false

  const start: StartGroup = request => {
    if (stopped || groups.size >= 128 || !allowed()) return 'The operator is busy. Try again shortly.'
    const checked = hosting.inspect(request.server)
    if (!checked.ok) return problems[checked.reason]
    const host = hosting.lifetime(checked.server.id)
    if (!host || host.aborted) return problems.gone
    const group = plan(request, checked.server, host)
    groups.add(group)
    return group
  }

  function plan({ members, leaderId, changed, invite }: GroupRequest, server: ServerListing, host: AbortSignal): Group {
    const names = new Map(members.map(({ id, name }) => [id, name]))
    const routes = new Map<string, Route>()
    const checks = new Map<string, Promise<boolean>>()
    const visits = new Map<string, { guest: Guest; listener: ReturnType<typeof addAbortListener> }>()
    const lifetime = new AbortController()
    const proposal = createProposal<Permit>({
      catalog, server, members: [...names.keys()], leaderId, changed,
      signal: AbortSignal.any([lifetime.signal, host]), holdForParty: true, discard: hosting.discard
    })
    const { id } = proposal.snapshot()!

    function withdraw(player: string) {
      const route = routes.get(player)
      routes.delete(player)
      route?.close()
    }

    function issue(player: string, choice: Choice['choice'], request: number) {
      const ticket = randomBytes(32).toString('base64url')
      const controller = new AbortController()
      let connected: ((guest: Guest) => void) | undefined
      const route: Route = {
        server, choice, id, request, name: names.get(player)!,
        claim(joined) {
          if (connected || routes.get(player) !== route || !proposal.snapshot()) return
          connected = joined
          tickets.delete(ticket)
          return {
            signal: controller.signal,
            async approve(visitor, socket, password) {
              // A discarded answer can still be finishing a password check. A new
              // choice should not count that as a wrong password for its own pipe.
              const previous = checks.get(player)
              if (previous) await previous
              if (routes.get(player) !== route || checks.has(player)) return false
              const arrival = { socket, name: route.name, ...(choice === 'watch' && { spectator: true as const }) }
              const check = proposal.approve(player, choice, () => visitor.approve(server, arrival, password, 'party'))
              checks.set(player, check)
              try {
                return await check
              } finally {
                checks.delete(player)
              }
            },
            disconnect() {
              if (routes.get(player) !== route) return
              withdraw(player)
              proposal.resetAccess(player)
            }
          }
        },
        install(guest) {
          routes.delete(player)
          const listener = addAbortListener(guest.signal, () => {
            if (visits.delete(player)) changed()
          })
          visits.set(player, { guest, listener })
          connected!(guest)
        },
        close() {
          tickets.delete(ticket)
          controller.abort()
        }
      }
      routes.set(player, route)
      tickets.set(ticket, route)
      invite(player, id, request, ticket)
    }

    function confirm(player: string) {
      let reason: string = problems.refused
      const outcome = proposal.confirm(player, (grants, ids) => {
        const admitted = hosting.join(server, grants)
        if (!admitted.ok) {
          reason = problems[admitted.reason]
          return false
        }
        ids.forEach((member, index) => routes.get(member)!.install(admitted.visits[index]))
        return true
      })
      if (outcome === 'confirmed') return
      // These two checks happen before the operator tries to redeem the grants.
      if (outcome === 'refused' && reason !== problems.full && reason !== problems.reconnecting) proposal.end()
      return outcome === 'refused' ? reason : problems[outcome]
    }

    const group: Group = {
      snapshot() {
        if (visits.size) return { visiting: { id, server: { ...server }, members: [...visits.keys()] } }
        const snapshot = proposal.snapshot()
        if (snapshot) return { proposal: snapshot }
      },
      act(player, command) {
        if (command.id !== id || (!names.has(player) && player !== leaderId)) return problems.closed
        if (command.type === 'back') {
          if (command.all) {
            if (player !== leaderId) return problems.leader
            for (const { guest } of visits.values()) guest.leave()
          } else visits.get(player)?.guest.leave()
          return
        }
        if (command.type === 'cancel-proposal') {
          if (!proposal.cancel(player)) return problems.closed
          return
        }
        const checked = hosting.inspect(server)
        if (!checked.ok) {
          proposal.end()
          return problems[checked.reason]
        }
        if (command.type === 'confirm') return confirm(player)
        if (command.type !== 'answer') return problems.closed
        const { choice, request = 0 } = command
        if (choice === 'watch' && !catalog.games.find(game => game.id === server.gameId)?.spectators) {
          return 'This game does not offer a spectator view.'
        }
        if (!proposal.answer(player, choice)) return problems.closed
        const previous = routes.get(player)
        if (previous?.choice === choice) {
          if (previous.request === request) return
          proposal.resetAccess(player)
        }
        withdraw(player)
        if (choice !== 'pass') issue(player, choice, request)
      },
      departed(player, nextLeader) {
        // Leaving or losing a private party does not expel anyone from a public game.
        leaderId = nextLeader
        names.delete(player)
        visits.get(player)?.listener[Symbol.dispose]()
        visits.delete(player)
      },
      close() {
        if (!groups.delete(group)) return
        lifetime.abort()
        for (const player of routes.keys()) withdraw(player)
        for (const { listener } of visits.values()) listener[Symbol.dispose]()
        visits.clear()
        changed()
      }
    }
    return group
  }

  function claim(ticket: string, id: string, expected: Choice, joined: (guest: Guest) => void) {
    const route = tickets.get(ticket)
    if (!route || route.id !== id || route.choice !== expected.choice || route.name !== expected.name ||
        route.server.id !== expected.server.id || !sameDestination(route.server, expected.server)) return
    return route.claim(joined)
  }

  return {
    start, claim,
    close() {
      stopped = true
      for (const group of groups) group.close()
    }
  }
}
