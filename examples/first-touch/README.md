# First Touch

A small optional example of [Protocol 2](../../sdk/README.md). The game ID is `first-touch`. The map IDs `pitch` and `court` select two rulesets that share one browser core. This game stays out of the default library.

The [manifest](game.json) describes the two maps. The [client](src/core.ts) sends the turn on screen and the player you chose. The [host](src/authority.ts) scores the first correct pass. An older turn costs nothing. GameLobby shows the result.

## Play it

With Node.js 22.19 or later, npm and Chrome, run these from GameLobby.

```sh
npm ci --ignore-scripts --include=dev --include=optional
npm --prefix examples/first-touch ci --ignore-scripts --include=dev --include=optional
npm --prefix examples/first-touch run build
npm run try:game -- examples/first-touch --trust-game first-touch --map court --players 2
```

Select **Launch**. Tap the player with a raised hand or use **Left**, **Right** and **Space**. For solo play use `--map pitch --players 1`. To run the automated checks after the build, use `npm --prefix examples/first-touch test` and `npm run test:example`.

## Copy the example

If you want a working copy, run `npm run create:game -- club-match` in GameLobby. Continue only after it reports **Created**. An existing folder stays untouched. Follow the README in the new folder to install, build and test it.
