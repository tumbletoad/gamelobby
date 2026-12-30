import type { Room, Command } from '../shared/protocol'
export interface View {
  room: Room | null
  selfId: string
  error: string
  inviteCode: string
  inviteUrl: string
  connected: boolean
  arenaAvailable: boolean
}
export interface Controls {
  send(command: Command): void
  leave(): void
  reconnect(): void
}
