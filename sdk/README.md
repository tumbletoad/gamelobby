# GameLobby SDK

Protocol 2 is the current private playtest contract. Build against the SDK in the GameLobby checkout that will launch your game. Keep game code in its own repository.

## Where to start

| Change | Read first | Working code in Arena |
| --- | --- | --- |
| Game ID, maps, teams, settings and statistics | [JSON Schema](game.schema.json), [types](catalog.ts), [validation](../scripts/manifest.ts) | [Game declaration](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/game.json) |
| Files to deliver | [Package layout and limits](../docs/integration.md#build-the-files), [build helper](build.mjs) | [Build](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/tools/build.mjs) |
| Browser entry and local controls | [GameSession](index.ts), [connection](connect.ts) | [Core entry](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/src/core.ts), [startup](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/src/client/game.ts), [cleanup](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/src/client/round.ts) |
| A map with one or more modes | [MapDefinition](catalog.ts), [the match lifecycle](../docs/integration.md#run-one-round) | [Sluice](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/maps/sluice/index.ts) |
| Player input, simulation and results | [AuthorityFactory](authority.ts), [delivery limits and reconnects](../docs/networking.md) | [Authority](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/src/authority.ts), [netcode](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/docs/netcode.md) |

## Build one match

1. Put `game.json` at the game root. Use a stable `id` and `protocolVersion: 2`. A game ID starts with a lowercase letter and can contain up to 48 lowercase letters, digits and hyphens in total. The launcher checks it against `--trust-game`. A map ID selects one layout and its `dist/maps/<id>.js`. Each round gets a fresh match ID.
2. Declare the default rules on the map. To [offer alternatives](../docs/integration.md#offer-more-than-one-mode), add `modeName` and `modes`. Use `match.modeId` in both the browser and the host simulation. An absent ID means the map default. GameLobby handles selection, teams, settings and results. Keep each player’s local preferences on that device.
3. For the reference stack, use Node.js 22.19 or later, npm, TypeScript and esbuild. From a sibling project link `"gamelobby-sdk": "file:../gamelobby/sdk"`. Bundle the browser core and each map separately as classic scripts. Pick a renderer that suits the game. Arena uses Three.js with WebGPU and WebGL 2. Bundle the trusted host simulation as a standalone ES module.
4. Call `connect()` from `gamelobby-sdk` once per round. Register listeners and prepare assets before `ready()`. Send commands with `session.send` after `onStart`. A game that needs an initial position can wait for the first snapshot through `onMessage`, as Arena does.
5. Export `createAuthority` using the types from `gamelobby-sdk/authority`. Validate commands against the sending seat and the current match. Decide scores on the host. Send a fresh state on reconnect. Plan for a [silent player](../docs/networking.md#when-a-player-stops-sending-input) and call `output.finish` once for a natural result. The lobby removes the game and keeps the party together.

## Verify the build

Run `npm ci --ignore-scripts --include=dev --include=optional` in GameLobby. Substitute your own folder, game ID and map ID for Arena's in these commands. The first check can run before you build the game. The second needs the finished files.

```sh
npm run check:game -- ../gamelobby-arena --manifest
npm run --silent check:game -- ../gamelobby-arena --sdk --json
```

Look at the report's warnings, download sizes and map coverage. The checks do not execute the game's host module. **Review the host code before running it.** It runs with the host's account permissions.

```sh
npm run try:game -- ../gamelobby-arena --trust-game arena --map heliostat --players 2 --verify
```

This checks startup, a guest reconnect and a warm rematch in Chrome. Remove `--verify` to play. Finish a round, compare results on both seats and change maps without leaving the party. Try each alternative and restore **Map default**. See [integration details](../docs/integration.md) and [playtest checks](../docs/playtesting.md).

For a small optional example, see [First Touch](../examples/first-touch/README.md).
