import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { WebSocket, type RawData } from 'ws'
import type { Catalog } from '../../sdk/catalog'
import { validVisitHello, visitEnvelope, visitFailure, visitPulse, visitWaiting, type VisitRequest } from '../../shared/visit'
import { createAccessPages, type AccessAccounts } from '../access/service'
import type { createAccounts } from '../accounts/service'
import { listenDirectory } from '../directory/service'
import { handshakeMs, paired } from '../wire'
import { createGroups } from './groups'
import type { Guest } from './publication'
import { createHosting, type Permit } from './service'

interface Options {
  catalog: Catalog
  accounts?: AccessAccounts & Pick<ReturnType<typeof createAccounts>, 'resolve'>
}

type Failure = keyof typeof visitFailure
type AccessPages = ReturnType<typeof createAccessPages>
type Approve = Parameters<AccessPages['issue']>[0]['approve']

/** Local integration only. The operator owns the directory, access pages and visitor routes.
 * The caller owns the account store and supplies a trusted local owner to publish a room. */
export async function listenCommunity({ catalog, accounts }: Options) {
  let access: AccessPages
  const directory = await listenDirectory({
    catalog, approve: () => undefined, accessPage: (req, res) => access.handle(req, res)
  })
  const { origin } = directory
  access = createAccessPages({ origin, accounts })
  const hosting = createHosting({ catalog, directory, resolve: accounts?.resolve })
  const groups = createGroups(catalog, hosting)
  const pending = new Set<(reason: Failure) => void>()
  const routes = new Map<string, Guest>()
  let closed = false

  function track(key: string, guest: Guest, session: AbortController) {
    routes.set(key, guest)
    addAbortListener(guest.signal, () => {
      routes.delete(key)
      session.abort()
    })
  }

  function acceptVisit(socket: WebSocket) {
    if (closed || pending.size >= 128) return socket.close(visitFailure.busy)
    const timeout = setTimeout(() => fail('refused'), handshakeMs).unref()
    pending.add(fail)
    socket.once('close', disconnect)
    socket.once('message', hello)

    function disconnect() {
      clearTimeout(timeout)
      pending.delete(fail)
      socket.off('message', hello)
      socket.off('close', disconnect)
    }
    function fail(reason: Failure) {
      disconnect()
      socket.close(visitFailure[reason])
    }
    function hello(data: RawData, binary: boolean) {
      if (binary || !Buffer.isBuffer(data) || data.length > visitEnvelope) return fail('refused')
      let value: unknown
      try { value = JSON.parse(data.toString()) } catch { return fail('refused') }
      if (!validVisitHello(catalog, origin, value)) return fail('refused')
      disconnect()
      if (closed || socket.readyState !== WebSocket.OPEN) return fail('gone')
      if (value.type === 'recover') {
        // Only the room can validate the second, rotating credential.
        const guest = routes.get(value.key)
        if (!guest) return fail('gone')
        if (!guest.resume(socket)) return fail('busy')
        socket.send(paired)
        return
      }
      begin(socket, value)
    }
  }

  function begin(socket: WebSocket, request: VisitRequest) {
    const { server, party, choice, name } = request
    // Avoid a sign-in prompt when a solo visitor could not enter.
    // A group can wait together for space and retry confirmation without signing in again.
    const checked = hosting.inspect(server, party ? undefined : choice)
    if (!checked.ok) return socket.close(visitFailure[checked.reason])
    const host = hosting.lifetime(server.id)
    if (!host || host.aborted) return socket.close(visitFailure.gone)
    const entry = party && groups.claim(party.ticket, party.id, request, joined)
    if (party && !entry) return socket.close(visitFailure.closed)

    const session = new AbortController()
    const key = randomBytes(32).toString('base64url')
    let visitor: ReturnType<typeof hosting.visitor>
    let account: string | undefined
    let held: Permit | undefined
    const stopHost = addAbortListener(host, () => fail('gone'))
    const stopEntry = entry && addAbortListener(entry.signal, () => fail('closed'))
    const start = performance.now()
    const deadline = Date.now() + 90_000
    let missed = 0
    const beat = setInterval(() => {
      if (!current()) return fail('closed')
      if (missed++ >= 2 || socket.bufferedAmount > visitEnvelope) return fail('refused')
      socket.send(visitPulse)
      socket.ping()
    }, 3500).unref()
    pending.add(fail)
    socket.on('pong', heard)
    socket.once('message', unexpected)
    socket.once('close', disconnected)

    function heard() { missed = 0 }
    function unexpected() { fail('refused') }
    function disconnected() { fail('closed') }
    function current() {
      return pending.has(fail) && socket.readyState === WebSocket.OPEN && !host?.aborted &&
        !entry?.signal.aborted && performance.now() - start < 90_000 && Date.now() < deadline
    }
    function detach() {
      if (!pending.delete(fail)) return false
      clearInterval(beat)
      stopHost[Symbol.dispose]()
      stopEntry?.[Symbol.dispose]()
      socket.off('message', unexpected)
      socket.off('close', disconnected)
      socket.off('pong', heard)
      return true
    }
    function fail(reason: Failure) {
      if (!detach()) return
      entry?.disconnect()
      if (held) hosting.discard(held)
      session.abort(reason)
      socket.close(visitFailure[reason])
    }
    function joined(guest: Guest) {
      // The room now owns the socket. A transport loss must not abort the visit.
      if (detach()) track(key, guest, session)
      else guest.leave()
    }
    function declined() {
      // Rotation during sign-in needs a fresh listing, not another password attempt.
      const state = hosting.inspect(server, party ? undefined : choice)
      if (!state.ok) fail(state.reason)
      return false
    }

    function settled(approved: boolean) {
      if (!approved) {
        // A disconnected submission can expire just after the room accepted the socket.
        if (routes.has(key)) session.abort()
        // A held approval can expire before the original sign-in deadline.
        else fail(!held && current() ? 'refused' : 'closed')
        return
      }
      const token = account
      if (token) addAbortListener(session.signal, () => {
        try { accounts?.handle({ type: 'revoke' }, token) } catch { /* The visit has already ended. */ }
      })
    }

    const approve: Approve = async (token, password, check) => {
      if (!current() || !check.current()) return false
      if (!visitor) {
        account = token
        visitor = hosting.visitor('loopback', session.signal, account)
      }
      if (!visitor || account !== token) {
        fail('busy')
        return false
      }
      if (entry) {
        const granted = await entry.approve(visitor, socket, password)
        if (!current() || !check.current()) {
          fail('closed')
          return false
        }
        if (!granted) return declined()
        socket.send(visitWaiting)
        return true
      }

      const arrival = { socket, name, ...(choice === 'watch' && { spectator: true as const }) }
      const permit = held ?? await visitor.approve(server, arrival, password)
      if (!permit) return declined()
      if (!current() || !check.current() || !visitor.current()) {
        hosting.discard(permit)
        fail('closed')
        return false
      }
      const admitted = hosting.join(server, [permit])
      if (!admitted.ok) {
        if ((server.password || server.accountsOnly) &&
            (admitted.reason === 'full' || admitted.reason === 'reconnecting')) {
          // Keep the exact pipe and approval. A retry sends no credentials and reserves no place.
          held = permit
          return admitted.reason
        }
        hosting.discard(permit)
        fail(admitted.reason)
        return false
      }
      held = undefined
      joined(admitted.visits[0])
      return true
    }

    if (server.password || server.accountsOnly) {
      const challenge = access.issue({ server, choice, signal: session.signal, approve, settled })
      if (!challenge) return fail('busy')
      socket.send(JSON.stringify({ type: 'route', key, challenge }))
    } else {
      socket.send(JSON.stringify({ type: 'route', key }))
      void approve(undefined, undefined, { signal: session.signal, current })
        .then(ok => { if (!ok) fail('refused') }, () => fail('refused'))
    }
  }

  function close() {
    closed = true
    for (const fail of pending) fail('gone')
    groups.close()
    access.close()
    hosting.close()
    return directory.close()
  }
  return { origin, catalog, startGroup: groups.start, publish: hosting.publish, acceptVisit, close }
}
