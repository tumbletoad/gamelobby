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

export function fileURL(digest: string): string {
  return '/files/' + digest.replaceAll('+', '-').replaceAll('/', '_')
}

export function playURL(gameId: string, mapId: string): string {
  return '/play/' + encodeURIComponent(gameId) + '/' + encodeURIComponent(mapId) + '/'
}
