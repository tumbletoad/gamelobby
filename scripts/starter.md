# GAME_NAME

Game ID `GAME_ID`. This is a copy of the optional First Touch example. See the [SDK interfaces](LOBBY_PATH/sdk/README.md), [manifest](game.json) and [integration guide](LOBBY_PATH/docs/integration.md) before changing the game.

From here, run `npm ci --ignore-scripts --include=dev --include=optional`, `npm run build` and `npm test` with Node.js 22.19 or later. Then run these in GameLobby after reviewing the host code.

```sh
npm run check:game -- ../GAME_ID --sdk
npm run try:game -- ../GAME_ID --trust-game GAME_ID --map court --players 2
```

Choose **Launch** in the first window. Press Ctrl+C to stop the host. Change the map ID in this command when you replace the example maps.
