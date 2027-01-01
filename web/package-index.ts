import { packageLimit } from '../sdk/catalog'
import type { PackageGroups } from '../shared/package'

export type Library = Record<string, PackageGroups>
export type Installs = Record<string, { groups: PackageGroups; used?: number }>

const id = /^[a-z][a-z0-9-]{0,47}$/
const hash = /^[a-zA-Z0-9+/]{64}$/
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function validGroups(groups: unknown) {
  return record(groups) && Object.hasOwn(groups, '') && Object.entries(groups).every(([map, files]) => {
    let total = 0
    const seen = new Set<string>()
    return (!map || id.test(map)) && Array.isArray(files) && files.length > 0 &&
      files.every(pair => {
        if (!Array.isArray(pair) || pair.length !== 2) return false
        const [digest, bytes] = pair
        if (typeof digest !== 'string' || !hash.test(digest) || seen.has(digest)) return false
        if (!Number.isSafeInteger(bytes) || bytes <= 0) return false
        seen.add(digest)
        total += bytes
        return total <= packageLimit
      })
  })
}

export function validLibrary(value: unknown): value is Library {
  return record(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([game, groups]) => id.test(game) && validGroups(groups))
}

export function installs(value: unknown): Installs {
  if (!record(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([game, entry]) =>
    id.test(game) && record(entry) && validGroups(entry.groups) &&
    (entry.used === undefined || (typeof entry.used === 'number' && Number.isSafeInteger(entry.used) && entry.used >= 0))
  )) as Installs
}

export function combine(owned: Installs, fallback: Installs) {
  for (const [game, entry] of Object.entries(fallback)) {
    const prior = Object.hasOwn(owned, game) ? owned[game] : undefined
    owned[game] = { ...prior, ...entry, groups: { ...prior?.groups, ...entry.groups } }
  }
  return owned
}

export function digests(groups: PackageGroups) {
  return Object.values(groups).flatMap(files => files.map(([digest]) => digest))
}

export function unreferenced(candidates: string[], ...retained: Installs[]) {
  const drop = new Set(candidates)
  for (const owned of retained) {
    for (const { groups } of Object.values(owned)) {
      for (const digest of digests(groups)) drop.delete(digest)
    }
  }
  return drop
}

type Entry = { bytes: number; coreBytes: number; maps: string[]; mapBytes: Record<string, number>; used?: number }

/** Count held bytes once per game and once per group. Only a complete core and map can launch. */
export function summarize(owned: Installs, sizes: Map<string, number>): Record<string, Entry> {
  const result: Record<string, Entry> = {}
  for (const [game, { groups, used }] of Object.entries(owned)) {
    const held = new Map<string, number>()
    const entry: Entry = { bytes: 0, coreBytes: 0, maps: [], mapBytes: {} }
    for (const [map, files] of Object.entries(groups)) {
      let bytes = 0
      let complete = true
      for (const [digest, size] of files) {
        if (sizes.get(digest) !== size) { complete = false; continue }
        held.set(digest, size)
        bytes += size
      }
      if (!map) entry.coreBytes = bytes
      else {
        if (bytes) entry.mapBytes[map] = bytes
        if (complete) entry.maps.push(map)
      }
    }
    if (!held.size) continue
    if (!groups[''].every(([digest, size]) => held.get(digest) === size)) entry.maps = []
    for (const bytes of held.values()) entry.bytes += bytes
    if (used !== undefined) entry.used = used
    result[game] = entry
  }
  return result
}
