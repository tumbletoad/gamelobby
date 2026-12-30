/** Call before bundling. Call the returned function on the finished output directory. */
export function beginGameBuild(): Promise<(dist: string) => Promise<void>>
/** Compare the SDK and the SHA-384 digests of the staged scripts with the game's build. */
export function matchesGameBuild(stamp: string, scripts: Record<string, string>): Promise<boolean>
