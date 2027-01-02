import type { DatabaseSync } from 'node:sqlite'
import {
  preferences, reviewedBy, settingsRequest, settingsVersion, type PreferenceChanges, type Preferences,
  type SettingsReply, type SyncCatalog
} from '../../shared/accounts'

/** Apply only the named overrides. A smaller catalog must not wipe the rest. */
function apply(current: Preferences, changes: PreferenceChanges) {
  if (changes.theme === null) delete current.theme
  else if (changes.theme) current.theme = changes.theme
  if (changes.favorites) {
    const { add = [], remove = [] } = changes.favorites
    const keep = (current.favorites ?? []).filter(id => !remove.includes(id) && !add.includes(id))
    current.favorites = [...keep, ...add]
  }
  const games = current.games ??= {}
  for (const [id, patch] of Object.entries(changes.games ?? {})) {
    const game = games[id] ??= {}
    for (const scope of ['player', 'local'] as const) {
      if (!patch[scope]) continue
      const values = game[scope] ??= {}
      for (const [key, value] of Object.entries(patch[scope])) {
        if (value === null) delete values[key]
        else values[key] = value
      }
      if (!Object.keys(values).length) delete game[scope]
    }
    if (!Object.keys(game).length) delete games[id]
  }
  if (!Object.keys(games).length) delete current.games
}

export function syncedSettings(db: DatabaseSync, catalog: SyncCatalog) {
  // What a reply says about the catalog and what the service accepts have to be the same one, also when the caller changes theirs.
  const sync = structuredClone(catalog)
  db.exec(`
    CREATE TABLE IF NOT EXISTS preferences (
      account TEXT PRIMARY KEY REFERENCES identities(id),
      version INTEGER NOT NULL,
      data TEXT NOT NULL CHECK(length(data) <= 12288)
    ) STRICT
  `)
  const reviewed = reviewedBy(sync)
  const read = db.prepare('SELECT version, data FROM preferences WHERE account = ?')
  // Two operators can share a file. Check the version again inside the write.
  const write = db.prepare(`
    INSERT INTO preferences VALUES (?, ?, ?)
    ON CONFLICT(account) DO UPDATE SET version = excluded.version, data = excluded.data
    WHERE preferences.version = ?
  `)
  return (accountId: string, value: unknown): SettingsReply => {
    const input = settingsRequest(value, sync)
    if (!input) return { type: 'invalid' }
    const row = read.get(accountId) ?? { version: 0, data: '{}' }
    if (!settingsVersion(row.version) || typeof row.data !== 'string') return { type: 'invalid' }
    let version = row.version
    if (input.type !== 'read' && input.version !== version) return { type: 'conflict' }
    const current = input.type === 'erase' ? {} : preferences(JSON.parse(row.data), 'stored')
    if (!current) return { type: 'invalid' }
    if (input.type === 'update') apply(current, input.changes)
    const visible = preferences(current, 'read', sync)
    if (!visible) return { type: 'invalid' }
    if (input.type !== 'read') {
      // Check the combined size, including fields hidden by this catalog.
      if (!preferences(current, 'stored')) return { type: 'invalid' }
      if (!write.run(accountId, version + 1, JSON.stringify(current), version).changes) return { type: 'conflict' }
      version++
    }
    return { type: 'settings', version, preferences: visible, reviewed }
  }
}
