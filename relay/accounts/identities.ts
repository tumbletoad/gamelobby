import { createHmac, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { opaque, type SyncCatalog } from '../../shared/accounts'
import { syncedSettings } from './settings'

export interface IdentityFile {
  path: string
  /** Private, independently generated 32-byte key. Keep it outside the database. */
  key: Uint8Array
}

export function identities(file?: IdentityFile, sync?: SyncCatalog) {
  if (file && (!file.path || !(file.key instanceof Uint8Array) || file.key.byteLength !== 32)) {
    throw new Error('Invalid identity store configuration.')
  }
  const key = file ? Buffer.from(file.key) : randomBytes(32)
  const lookup = (email: string) => createHmac('sha256', key).update(email).digest('hex')
  const db = new DatabaseSync(file?.path ?? ':memory:')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS config (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), fingerprint TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS identities (mailbox TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL) STRICT;
    `)
    // Fail on an accidental key change instead of silently assigning everyone new IDs.
    const fingerprint = lookup('GameLobby identity store v1')
    db.prepare('INSERT OR IGNORE INTO config VALUES (1, ?)').run(fingerprint)
    if (db.prepare('SELECT fingerprint FROM config WHERE singleton = 1').get()?.fingerprint !== fingerprint) {
      throw new Error('Identity store key mismatch.')
    }

    const find = db.prepare('SELECT id FROM identities WHERE mailbox = ?')
    const add = db.prepare(`
      INSERT INTO identities (mailbox, id)
      SELECT ?, ? WHERE (SELECT COUNT(*) FROM identities) < 10000
      ON CONFLICT(mailbox) DO NOTHING
    `)
    return {
      lookup,
      settings: sync && syncedSettings(db, sync),
      verified(mailbox: string) {
        if (!find.get(mailbox)) add.run(mailbox, randomBytes(32).toString('hex'))
        const id = find.get(mailbox)?.id
        if (opaque(id)) return id
      },
      close() {
        key.fill(0)
        db.close()
      }
    }
  } catch (error) {
    db.close()
    throw error
  }
}
