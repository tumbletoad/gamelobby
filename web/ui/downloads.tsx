import { useEffect, useState } from 'preact/hooks'
import { clearPackageCache, packageStorage } from '../packages'
import { megabytes } from '../rules'
import { Confirm } from './confirm'

/** What the games keep on this device, and a way to get the space back. */
export function Downloads() {
  const [held, setHeld] = useState<Awaited<ReturnType<typeof packageStorage>> | null>(null)
  const [failed, setFailed] = useState(false)
  const measure = () => packageStorage().then(setHeld)
  useEffect(() => void measure(), [])

  async function clear() {
    setFailed(await clearPackageCache().then(() => false, () => true))
    await measure()
  }
  return (
    <section class="fields" aria-label="Downloads">
      <header><h3>Downloads</h3></header>
      <div class="setting">
        <div>
          <span>Game files</span>
          <p>{held?.persistent === false ? 'Kept until you close this window.' : 'Kept so a map you played opens faster.'} Clearing them only means a new download.</p>
          {failed && <p class="mistake" role="alert">The files could not be cleared. Close other GameLobby windows and try again.</p>}
        </div>
        <div class="row">
          <span class="value" role="status">{held && (held.bytes ? megabytes(held.bytes) : 'None')}</span>
          {!!held?.bytes && <Confirm ask="Clear all?" label="Clear game files" onConfirm={() => void clear()}>Clear</Confirm>}
        </div>
      </div>
    </section>
  )
}
