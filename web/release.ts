// The builder declares this in the same JavaScript module as the lobby.
// Only source-level tests run without a staged release.
declare const __GAMELOBBY_REVISION__: string
declare const __GAMELOBBY_FILES__: string
export const shellRevision = typeof __GAMELOBBY_REVISION__ === 'string' ? __GAMELOBBY_REVISION__ : ''
export const fileIndexDigest = typeof __GAMELOBBY_FILES__ === 'string' ? __GAMELOBBY_FILES__ : ''
