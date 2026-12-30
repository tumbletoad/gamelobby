import type { Catalog, Setting, Settings, Value } from '../sdk/index'
import type { Command, Event, Room } from '../shared/protocol'
import type { DesktopBridge, Sharing } from '../desktop/bridge'
import { connectRoom } from './network'
import { mountGame } from './frame'
import { fitSettings, loadProfile, saveProfile, type Profile } from './profile'
import { codeIn, findGame, findMap, readInvitation } from './rules'

export type Page = 'games' | 'party' | 'settings'

export interface State {
  catalog: Catalog
  page: Page
  profile: Profile
  link: 'offline' | 'connecting' | 'online' | 'reconnecting'
  room: Room | null
  selfId: string
  /** The code this page was opened with. */
  invited: string
  inviteUrl: string
  /** The party runs on this computer, through the desktop app. */
  hosting: boolean
  problem: string
  /** Own game download, 0 to 1. */
  progress: number
  desktop: DesktopBridge | null
  sharing: Sharing | null
}

type Connection = ReturnType<typeof connectRoom>
type Scope = 'game' | 'map' | 'player'

/** Holds what the interface shows and turns its actions into room commands. */
export class Lobby {
  state: State
  private connection?: Connection
  private frame?: ReturnType<typeof mountGame>
  /** The room as the server last described it, before local edits. */
  private confirmed: Room | null = null
  /** Where friends reach the host this page is connected to. */
  private hostOrigin = location.origin

  constructor(catalog: Catalog, private readonly changed: () => void) {
    const desktop = window.gamelobby ?? null
    const invited = codeIn(location.hash)
    this.state = {
      catalog, page: 'games', profile: loadProfile(), link: 'offline', room: null, selfId: '', invited,
      inviteUrl: '', hosting: false, problem: '', progress: 0, desktop, sharing: null
    }
    window.addEventListener('hashchange', () => {
      const code = codeIn(location.hash)
      if (!code || code === this.state.room?.code) return
      this.leave()
      this.set({ invited: code, page: 'games' })
    })
    if (desktop) {
      desktop.onSharing(sharing => this.setSharingState(sharing))
      void desktop.sharing().then(sharing => this.setSharingState(sharing))
      desktop.setTheme(this.state.profile.theme)
    }
  }

  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    this.changed()
  }

  readonly show = (page: Page) => this.set({ page, problem: '' })
  readonly dismiss = () => this.set({ problem: '' })
  readonly forgetInvitation = () => {
    history.replaceState(null, '', location.pathname)
    this.set({ invited: '', problem: '' })
  }

  readonly remember = (patch: Partial<Profile>) => {
    const profile = { ...this.state.profile, ...patch }
    saveProfile(profile)
    if (patch.theme) this.state.desktop?.setTheme(patch.theme)
    this.set({ profile })
  }

  readonly rename = (name: string) => {
    this.remember({ name })
    if (this.state.room) this.send({ type: 'rename', name })
  }

  readonly send = (command: Command) => this.connection?.send(command)

  /** Show the edit at once. An error restores what the server last confirmed. */
  readonly configure = (scope: 'game' | 'map', id: string, value: Value) => {
    const { room } = this.state
    if (!room) return
    const key = scope === 'game' ? 'gameSettings' : 'mapSettings'
    this.set({ room: { ...room, [key]: { ...room[key], [id]: value } } })
    this.send({ type: 'setting', scope, id, value })
  }

  readonly personalize = (gameId: string, kind: 'player' | 'local', id: string, value: Value) => {
    const { profile, room, selfId } = this.state
    const stored = profile.games[gameId]
    this.remember({ games: { ...profile.games, [gameId]: { ...stored, [kind]: { ...stored?.[kind], [id]: value } } } })
    if (room?.gameId !== gameId) return
    if (kind === 'local') return this.frame?.setLocalSettings(this.localSettings(gameId))
    this.set({ room: { ...room, players: room.players.map(player =>
      player.id === selfId ? { ...player, settings: { ...player.settings, [id]: value } } : player) } })
    this.send({ type: 'setting', scope: 'player', id, value })
  }

  private stored(gameId: string, kind: 'player' | 'local'): Settings {
    const game = findGame(this.state.catalog, gameId)
    const fields: Setting[] = (kind === 'player' ? game?.playerSettings : game?.localSettings) ?? []
    return fitSettings(fields, this.state.profile.games[gameId]?.[kind])
  }

  readonly localSettings = (gameId: string) => this.stored(gameId, 'local')

  readonly create = (gameId: string, mapId: string) => {
    const name = this.state.profile.name.trim()
    this.hostOrigin = location.origin
    this.connect({ type: 'create', name, gameId, mapId, settings: this.stored(gameId, 'player') })
  }

  readonly join = async (text: string) => {
    const { profile: { name }, desktop } = this.state
    const invitation = readInvitation(text)
    if (!invitation) return this.set({ problem: 'That is not an invitation. Paste the whole link.' })
    const { code, link } = invitation
    // A code alone does not say which computer hosts the party.
    if (desktop && !link) return this.set({ problem: 'A code alone is not enough here. Paste the whole link.' })
    let url: string | undefined
    this.hostOrigin = location.origin
    if (link && link.origin !== location.origin) {
      // A browser opens the friend's own lobby. The app stays on its own files and only connects there.
      if (!desktop) return location.assign(link)
      this.set({ link: 'connecting', problem: '' })
      const host = await desktop.resolveInvite(text)
      if (!host.ok) return this.set({ link: 'offline', problem: {
        invalid: 'That link does not lead to a party.',
        unreachable: `No answer from ${link.host}. Check that you are on the same network and that your friend is still sharing.`,
        version: 'Your friend runs a different version of GameLobby. Open the link in a browser, or use the same version.'
      }[host.reason] })
      url = host.socketUrl
      this.hostOrigin = link.origin
    }
    this.connect({ type: 'join', name: name.trim(), code }, url)
  }

  private connect(entry: Command, url?: string) {
    this.connection?.close()
    this.set({ link: 'connecting', problem: '', hosting: !!this.state.desktop && !url })
    let entered = false
    this.connection = connectRoom(this.state.catalog, {
      onOpen: () => {
        this.set({ link: 'online' })
        if (!entered) this.send(entry)
        entered = true
      },
      onReconnecting: () => this.set({ link: 'reconnecting' }),
      onEvent: event => this.receive(event),
      onClose: reason => this.end(reason)
    }, url)
  }

  private receive(event: Event) {
    if (event.type === 'data') return this.frame?.deliver(event)
    if (event.type === 'error') {
      if (event.code === 'removed' || !this.state.room) return this.end(event.message)
      return this.set({ problem: event.message, room: this.confirmed })
    }
    const { room, selfId } = event
    const before = this.confirmed
    const entered = !before
    this.confirmed = room
    if (location.hash !== `#join=${room.code}` && this.hostOrigin === location.origin) {
      history.replaceState(null, '', `#join=${room.code}`)
    }
    const playing = room.phase !== 'lobby'
    this.set({
      room, selfId, invited: '', inviteUrl: this.inviteUrl(room.code),
      problem: entered || before.phase !== room.phase ? '' : this.state.problem,
      ...(entered || (playing && before.phase === 'lobby') ? { page: 'party' as const } : {})
    })
    if (before?.gameId !== room.gameId) this.sendOwnSettings(room)
    this.follow(room, selfId)
  }

  /** Only the room says which game it plays. Bring this device's choices for that one. */
  private sendOwnSettings(room: Room) {
    const current = room.players.find(player => player.id === this.state.selfId)?.settings ?? {}
    for (const [id, value] of Object.entries(this.stored(room.gameId, 'player'))) {
      if (current[id] !== value) this.send({ type: 'setting', scope: 'player', id, value })
    }
  }

  /** Open, start or close the game to match the room. */
  private follow(room: Room, selfId: string) {
    const match = room.phase === 'lobby' ? null : room.match
    if (this.frame && this.frame.matchId !== match?.id) this.closeGame()
    if (match && !this.frame) {
      this.set({ progress: 0 })
      this.state.desktop?.setPlaying(true, this.state.profile.fullscreen)
      this.frame = mountGame(match, selfId, this.send, this.localSettings(match.gameId), {
        title: findMap(this.state.catalog, match)?.name,
        onProgress: progress => this.set({ progress })
      })
    }
    if (room.phase === 'playing') this.frame?.start()
  }

  private closeGame() {
    this.frame?.dispose()
    this.frame = undefined
    this.state.desktop?.setPlaying(false, false)
  }

  readonly leave = () => {
    this.connection?.close()
    this.end('')
  }

  private end(problem: string) {
    this.connection = undefined
    this.confirmed = null
    this.closeGame()
    if (this.hostOrigin !== location.origin) void this.state.desktop?.leaveHost()
    // Keep a failed invitation in view so the player can try it again.
    const code = problem ? codeIn(location.hash) : ''
    if (!code) history.replaceState(null, '', location.pathname)
    this.set({ link: 'offline', room: null, selfId: '', invited: code, page: 'games', problem })
  }

  private setSharingState(sharing: Sharing) {
    this.set({ sharing })
    if (this.state.room) this.set({ inviteUrl: this.inviteUrl(this.state.room.code) })
  }

  readonly share = async (on: boolean) => {
    const { desktop } = this.state
    if (desktop) this.setSharingState(await desktop.setSharing(on))
  }

  /** Empty when no other computer can use a link yet. */
  private inviteUrl(code: string): string {
    const { desktop, sharing } = this.state
    let origin = this.hostOrigin
    if (desktop && origin === location.origin) {
      if (!sharing?.on || !sharing.port || !sharing.addresses[0]) return ''
      origin = `http://${sharing.addresses[0]}:${sharing.port}`
    }
    return `${origin}/#join=${code}`
  }
}
