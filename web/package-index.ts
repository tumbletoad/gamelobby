import { packageLimit } from '../sdk/catalog'
import type { PackageGroups } from '../shared/package'

export type Library = Record<string, PackageGroups>
export type Installs = Record<string, { groups: PackageGroups }>

const id = /^[a-z][a-z0-9-]{0,47}$/
const hash = /^[a-zA-Z0-9+/]{64}$/
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function validGroups(groups: unknown): groups is PackageGroups {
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
  const result: Installs = {}
  for (const [game, entry] of Object.entries(value)) {
    if (id.test(game) && record(entry) && validGroups(entry.groups)) {
      result[game] = { groups: entry.groups }
    }
  }
  return result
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

// Prefer complete maps and those with a distinctive file. Retain ambiguous
// partial owners only if a shared file would otherwise be unreachable.
export function legacyMaps(groups: PackageGroups, held: Map<string, number>) {
  const counts = new Map<string, number>()
  for (const hash of digests(groups)) counts.set(hash, (counts.get(hash) ?? 0) + 1)
  const selected = new Set<string>()
  const covered = new Set<string>()
  for (const [map, files] of Object.entries(groups)) {
    if (!map || files.every(([hash, size]) => held.get(hash) === size) ||
        files.some(([hash, size]) => held.get(hash) === size && counts.get(hash) === 1)) {
      if (map) selected.add(map)
      for (const [hash] of files) covered.add(hash)
    }
  }
  for (const [map, files] of Object.entries(groups)) {
    if (files.some(([hash, size]) => !covered.has(hash) && held.get(hash) === size)) selected.add(map)
  }
  return selected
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

/** Count all retained versions once per digest. Only current descriptors determine readiness. */
export function summarize(owned: Installs, fallback: Installs, sizes: Map<string, number>, outdated: boolean) {
  const result: Record<string, Entry> = {}
  const complete = (files: PackageGroups[string]) => files.every(([hash, size]) => sizes.get(hash) === size)
  for (const game of new Set([...Object.keys(owned), ...Object.keys(fallback)])) {
    const disk = Object.hasOwn(owned, game) ? owned[game].groups : {}
    const local = Object.hasOwn(fallback, game) ? fallback[game].groups : {}
    const groups = { ...disk, ...local }
    const current = outdated ? local : groups
    const entry: Entry = { bytes: 0, coreBytes: 0, maps: [], mapBytes: {} }
    if (current[''] && complete(current[''])) {
      entry.maps = Object.keys(current).filter(map => map && complete(current[map]))
    }

    const held = new Set<string>()
    for (const map of Object.keys(groups)) {
      const counted = new Set<string>()
      let bytes = 0
      for (const source of [disk, local]) {
        if (!Object.hasOwn(source, map)) continue
        for (const [digest, size] of source[map]) {
          if (sizes.get(digest) !== size || counted.has(digest)) continue
          counted.add(digest)
          bytes += size
          if (!held.has(digest)) entry.bytes += size
          held.add(digest)
        }
      }
      if (!map) entry.coreBytes = bytes
      else if (bytes) entry.mapBytes[map] = bytes
    }
    if (held.size) result[game] = entry
  }
  return result
}
