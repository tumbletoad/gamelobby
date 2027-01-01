/** Finish writing game.json, then call this from the game folder or supply that folder. Call the returned function on the finished output directory. */
export function beginGameBuild(root?: string): Promise<(dist: string) => Promise<void>>
/** Compare game.json, the SDK and the SHA-384 digests of the staged scripts with the game's build. */
export function matchesGameBuild(stamp: string, scripts: Record<string, string>, source: object): Promise<boolean>
