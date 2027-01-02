import type { IncomingMessage } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { budget } from '../relay/operator-limits'
import { inputLimit } from '../shared/protocol'
import { localLobby, type Community } from './directory'
import type { StartGroup } from './room/visits'

export interface CommunityVisits extends Community {
  startGroup: StartGroup
  acceptVisit(socket: WebSocket): void
}

/** Proposals require the local lobby origin even when the group service handles tickets directly. */
export function localVisitor(req: IncomingMessage, community?: CommunityVisits) {
  const { headers, headersDistinct } = req
  const origin = 'http://' + headers.host
  return localLobby(req) && community?.origin !== origin && headersDistinct.origin?.length === 1 &&
    headers.origin === origin && (headers['sec-fetch-site'] ?? 'same-origin') === 'same-origin' &&
    headers.authorization === undefined && headers['proxy-authorization'] === undefined &&
    headers['content-length'] === undefined && headers['transfer-encoding'] === undefined &&
    headers['sec-websocket-protocol'] === undefined
}

/** Only an explicitly configured, loopback-bound lobby can pass a visit to its operator. */
export function visitorListener(community: CommunityVisits) {
  const allow = budget(24, 128)
  const sockets = new WebSocketServer({
    noServer: true, path: '/visit', maxPayload: inputLimit + 16,
    maxFragments: 128, maxBufferedChunks: 512, perMessageDeflate: false,
    verifyClient({ req }: { req: IncomingMessage }) {
      return localVisitor(req, community) && sockets.clients.size < 256 && allow()
    }
  })
  return sockets
}
