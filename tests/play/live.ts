interface Picture {
  phase: string
  liveFrom: number
  net: { serverTick: number, ack: number }
}

interface Batch {
  tick: number
  commands: { seq: number }[]
}

// Arena predicts ahead. Require the host to be past the countdown too, then
// see it retire a command issued against that live snapshot on this connection.
export class LiveInput {
  private lastTick: number
  private baseline?: number
  private command?: number
  confirmedAt?: number

  constructor(afterTick = 0) { this.lastTick = afterTick }

  get awaitingInput() { return this.baseline !== undefined && this.command === undefined }

  sent(batch: Batch) {
    if (this.baseline === undefined || this.command !== undefined || batch.tick < this.lastTick) return
    const seq = batch.commands.at(-1)?.seq
    if (seq !== undefined && seq > this.baseline) this.command = seq
  }

  frame({ phase, liveFrom, net: { serverTick, ack } }: Picture) {
    if (this.confirmedAt !== undefined || serverTick <= this.lastTick) return
    this.lastTick = serverTick
    if (phase !== 'live' || serverTick <= liveFrom) {
      this.baseline = this.command = undefined
    } else {
      // Input numbering starts over when the host resets the stream.
      if (this.baseline !== undefined && ack < this.baseline) this.command = undefined
      if (this.command !== undefined && ack >= this.command) this.confirmedAt = serverTick
      this.baseline = ack
    }
  }
}
