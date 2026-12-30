import type { Command, Event } from '../shared/protocol'
import { createUI } from './ui/index'
import type { View } from './interface'
import { mountGame } from './frame'

const invitation = () => new URLSearchParams(location.hash.slice(1)).get('join')?.trim().toUpperCase() ?? ''
const view: View = {
  room: null, inviteCode: invitation(), inviteUrl: '', selfId: '', error: '', connected: false,
  arenaAvailable: document.documentElement.dataset.arena === 'true'
}
let socket: WebSocket
const utf8 = new TextEncoder()
let frame: ReturnType<typeof mountGame> | undefined
const render = createUI(document.getElementById('app')!, { send, leave, reconnect })
const display = () => render({ ...view })

function send(msg: Command) {
  if (socket?.readyState !== WebSocket.OPEN) return
  // Drop late gameplay packets instead of growing a queue of obsolete positions.
  if (msg.type === 'data' && socket.bufferedAmount > 128 * 1024) return
  try {
    const json = JSON.stringify(msg)
    if (json.length <= 16384 && utf8.encode(json).byteLength <= 16384) socket.send(json)
  } catch {
    // A non-JSON game message is invalid on this transport.
  }
}

function clearRoom() {
  frame?.dispose()
  frame = undefined
  view.selfId = ''
  view.room = null
  view.inviteUrl = ''
  view.inviteCode = invitation()
  view.connected = false
}

function leave() {
  history.replaceState(null, '', location.pathname)
  reconnect()
}

function reconnect() {
  socket?.close()
  clearRoom()
  view.error = ''
  display()
  const url = new URL('/ws', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = socket = new WebSocket(url)
  ws.onopen = () => {
    if (ws !== socket) return
    view.connected = true
    display()
  }
  ws.onclose = () => {
    if (ws !== socket) return
    clearRoom()
    view.error = 'Connection lost. Reconnect to join again.'
    display()
  }
  ws.onmessage = ({ data }) => {
    if (ws !== socket) return
    const event: Event = JSON.parse(data)
    if (event.type === 'data') return frame?.deliver(event)
    if (event.type === 'error') {
      view.error = event.message
      display()
      return
    }
    const { room, selfId } = event
    const url = new URL(location.pathname, location.origin)
    url.hash = 'join=' + encodeURIComponent(room.code)
    if (location.href !== url.href) history.replaceState(null, '', url.href)
    Object.assign(view, { room, selfId, inviteCode: room.code, inviteUrl: url.href, error: '' })
    const active = room.phase === 'loading' || room.phase === 'playing'
    if (frame && (!active || frame.matchId !== room.match?.id)) {
      frame.dispose()
      frame = undefined
    }
    display()
    if (active && room.match && !frame) frame = mountGame(room.match, selfId, send)
    if (room.phase === 'playing') frame?.start()
  }
}

window.addEventListener('hashchange', () => {
  if (invitation() !== view.inviteCode) reconnect()
})
reconnect()
