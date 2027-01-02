import {
  advancesLoading, loadingIdleMs, loadingLimitMs, loadingReport, type LoadingCommand, type LoadingReport
} from '../../shared/protocol'

// Renew a long download only for sustained activity. A one-byte trickle or
// percentage-only client cannot hold everyone indefinitely. Each renewal
// spends new bytes from this selection, never a total chosen by the guest.
const renewalBytes = 1024 * (loadingLimitMs / 1000)

export class LoadingSeat {
  private idle: NodeJS.Timeout
  private deadline: NodeJS.Timeout
  private received = 0
  private credit = 0

  constructor(private readonly maxBytes: number, private readonly timeout: () => void) {
    this.idle = setTimeout(timeout, loadingIdleMs)
    this.deadline = setTimeout(this.checkDownload, loadingLimitMs)
  }

  private readonly checkDownload = () => {
    if (!this.received) return this.timeout() // Older clients only report percentages.
    // Never bank a burst for a later window. If the last report was short,
    // keep the existing idle deadline. That gives the final verification or
    // a throttled byte report time to arrive without rewarding a trickle.
    this.credit = Math.min(0, this.credit - renewalBytes)
    this.deadline = setTimeout(this.checkDownload, loadingLimitMs)
  }

  /** Byte-only progress refreshes just this seat, without broadcasting a room update. */
  progress(previous: LoadingReport | undefined, command: LoadingCommand): LoadingReport | undefined {
    if (!advancesLoading(previous, command, this.received)) return
    if (command.type === 'progress' && command.received !== undefined) {
      if (command.received > this.maxBytes) return
      this.credit += command.received - this.received
      this.received = command.received
      if (this.credit < 0) return
    }
    const starting = command.type === 'preparing' || command.percent === 100
    if (starting && previous?.step !== 'prepare' && previous?.percent !== 100) {
      clearTimeout(this.deadline)
      this.deadline = setTimeout(this.timeout, loadingLimitMs)
    }
    if (starting || command.percent || this.received) {
      clearTimeout(this.idle)
      this.idle = setTimeout(this.timeout, loadingIdleMs)
    }
    const report = loadingReport(command)
    if (report.step !== previous?.step || report.percent !== previous.percent) return report
  }

  stop() {
    clearTimeout(this.idle)
    clearTimeout(this.deadline)
  }
}
