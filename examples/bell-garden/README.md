# Bell Garden

A complete small game for GameLobby. One bell glows. Move to it and ring it before your friends do.

Read it in one sitting, change a rule, then copy the folder to start your own game. This tutorial runs in its own local party. The standard GameLobby library only lists Arena.

![Two rows of bells in daylight](art/courtyard.png)

## Play it

You need Node.js 22.19 or later, Chrome and a GameLobby checkout after `npm ci`.

```sh
cd examples/bell-garden
npm ci
npm run build
cd ../..
npm run try:game -- examples/bell-garden --trust-game bell-garden --players 2 --map eclipse
```

Two windows open in the same party. In Player 1's window, select **Launch**. To play alone, use `--players 1 --map courtyard`. Press Ctrl+C in the terminal to stop.

To play with friends on your own network, [pack a party](../../docs/integration.md#pack-a-party-for-friends). You can include Arena and switch between the two games without inviting everybody again.

| Key | Action |
| --- | --- |
| Left arrow, Right arrow | Previous or next bell |
| Space | Ring |

Change these under **Preferences**, even during a round. In Eclipse, Next goes clockwise.

| | Courtyard | Eclipse |
| --- | --- | --- |
| Players | 1 to 4, each for themselves | 2 to 4 in two teams |
| Ends | At the chosen number of bells | When the moon covers the sun |
| A miss | Wait half a second | Wait half a second and lose a point |

## Read it

1. **[game.json](game.json)** tells GameLobby which maps, teams, settings, keys and result columns to show. The lobby builds every menu from this file, so the game has none.
2. **[src/protocol.ts](src/protocol.ts)** defines the two messages. A player sends the turn they saw and the bell they rang. The turn uses four bytes so that a late strike from turn 0 stays distinct from a strike on turn 256. The authority sends back the whole board.
3. **[src/authority.ts](src/authority.ts)** holds the rules of both maps. It runs on the host's computer and is the only code that awards points.
4. **[src/core.ts](src/core.ts)** connects to the lobby, reads the keys and draws the bells. [src/draw.ts](src/draw.ts) has the shapes.
5. **[maps/courtyard/view.ts](maps/courtyard/view.ts)** and **[maps/eclipse/view.ts](maps/eclipse/view.ts)** draw what differs. Each has a `layout.json` with the bell positions. Players download only the map they play.
6. **[build.mjs](build.mjs)** bundles everything into `dist/` and writes the SDK receipt that GameLobby checks.

When you write your own rules, keep these three ideas in mind.

- **Never trust a message.** `decodeStrike` rejects anything except a bell rung in the current turn. A strike that arrives just after a friend's costs nothing.
- **Send the whole round.** Every snapshot is complete, so the next one repairs a gap.
- **Expect people to drop out.** The lobby holds a lost seat for a few seconds. The authority keeps the score and sends the current round when the player returns.

## Change it

Let the party choose what a miss costs in Eclipse. Stop the running party with Ctrl+C and run `cd examples/bell-garden` from the GameLobby root.

1. In `game.json`, add this second entry to Eclipse's `settings` array.

   ```json
   { "id": "penalty", "label": "Points lost on a miss", "kind": "number", "default": 1, "min": 0, "max": 5, "step": 1 }
   ```

2. In `src/authority.ts`, replace `if (eclipse) seat.score--` with the following line.

   ```ts
   if (eclipse) seat.score -= match.mapSettings.penalty as number
   ```

3. In `authority.test.mjs`, find the Eclipse test with a miss. Change its settings to `{ seconds: 5, penalty: 3 }` and the expected `dawn` score to `-3`.
4. Build and test from the example folder.

   ```sh
   npm run build
   npm test
   ```

Return to GameLobby with `cd ../..` and start the party again. The new setting is under **Match**. For a quicker change, move a bell in a `layout.json` and rebuild.

## Make it yours

Copy this folder next to your GameLobby checkout, leaving out `node_modules` and `dist`. Include a copy of GameLobby's [MIT license](../../LICENSE) with the code and pictures you reuse. Start in the new folder.

1. Replace `../../sdk` with `../gamelobby/sdk` in `package.json` and `game.json`.
2. Delete `package-lock.json` and run `npm install`. This writes a new lock file for the new path.
3. Choose a new `id` and `name` in `game.json`. Pass the new ID to `--trust-game`.
4. Replace the pictures in `art/`. Keep the subject in the middle, because the lobby crops the sides.
5. Run `npm run build` and `npm test` in your new folder.

In GameLobby, run `npm run check:game -- ../<your-folder> --sdk` to check the package. See `docs/integration.md` in the GameLobby checkout for the complete guide.
