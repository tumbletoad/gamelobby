/** Files are addressed by content. The empty path is the package's entry script. */
export interface Resource {
  path: string
  bytes: number
  digest: string
  later?: true
}

export interface LaunchFiles {
  core: Resource[]
  map: Resource[]
}

export const preloadHeader = 'gamelobby-preload'
export const validPreloadRate = (kib: number) => Number.isInteger(kib) && kib >= 32 && kib <= 2048

/** The empty group ID identifies the core. A digest counts once per group. */
export type PackageGroups = Record<string, [digest: string, bytes: number][]>

export function groupFiles(files: Resource[]): [string, number][] {
  return [...new Map(files.filter(file => file.bytes).map(file => [file.digest, file.bytes]))]
}

export function fileKey(digest: string): string {
  return digest.replaceAll('+', '-').replaceAll('/', '_')
}

export function fileURL(digest: string): string {
  return '/files/' + fileKey(digest)
}

export function playURL(gameId: string, mapId: string): string {
  return '/play/' + encodeURIComponent(gameId) + '/' + encodeURIComponent(mapId) + '/'
}
