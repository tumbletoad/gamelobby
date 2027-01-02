# Bring a game to GameLobby

Protocol 2 is for reviewed games in a private playtest. Expect changes while Arena and the lobby evolve together.

Start with the [SDK interfaces and source map](../sdk/README.md). Use the same checkout for the lobby and your game's SDK. The working reference is [Arena](https://github.com/tumbletoad/gamelobby-arena/tree/main).

## What players choose

GameLobby handles invitations, the party, map and mode selection, settings, teams, downloads, launch and results. Games provide their own world, controls, objectives, match HUD and final action. Start in the selected map.

**Ship each map once.** A location has one ID, one preview, one set of player limits and one package. Players can use the same arena for an objective round and a free-for-all. Leave the party, invitation and downloaded files in place when they switch rules.

### Offer more than one mode

Put the map’s default rules directly on the map. A map with only one way to play needs no extra fields. To offer alternatives, name the default in `modeName` and add a `modes` array with one to eight entries. Here’s a complete optional entry for a game with individual scoring.

```json
{
  "id": "deathmatch",
  "name": "Free-for-all deathmatch",
  "description": "First to 20 kills wins.",
  "format": "Individual",
  "teams": [],
  "settings": []
}
```

- Give each alternative a unique ID on that map. Start with a lowercase letter and use up to 48 lowercase letters, digits and hyphens in total. Reuse an ID across maps or games when it means the same thing. Keep its name consistent. The first occurrence supplies the label in the party’s **Mode** menu.
- Supply the six fields above on every alternative. Declare its own `stats`, `teamBalance`, `teamScoreLabel` and `fill` as needed. Omitted rules stay absent. An individual mode can drop team points and objective statistics even when the map normally has both.
- Read `match.modeId` in the browser **and** in `createAuthority`. It is absent for the map default. Start the selected rules, spawn points, interactions and scoring in both places. On Sluice the pumps matter for the default objective. Deathmatch leaves them idle.
- To look up rules, call `resolveMode(originalMap, match.modeId)` on the original catalog entry. An unknown explicit ID returns `undefined`. Reject that match. The resolved map retains the map ID and name. Look in the original `modes` for the alternative’s name. The package URL always uses the map ID.

GameLobby keeps the host’s preference with the party. If a map lacks that alternative, the lobby announces its own default for this visit. A later map can use the preference again. **Map default** clears it. Only the rules actually played enter the match and its result.

### Describe the game

Start with [the manifest schema](../sdk/game.schema.json) and [the TypeScript types](../sdk/catalog.ts). Put `game.json` in the game repository root. Give every game and map a stable ID, name, description and preview image. Each map declares its player limits, teams, display format and settings. Declare key bindings once in the game’s `localSettings`. Use an empty team list for individual play. Use `format` to describe the grouping, such as “Two teams”.

| Field | Who changes it | Example | Sent to the match |
| --- | --- | --- | --- |
| `settings` | Party host | Bot difficulty | All players and the host simulation |
| `maps[].settings` or `maps[].modes[].settings` | Party host | Time limit under the selected rules | All players and the host simulation |
| `playerSettings` | Each player | Armour colour | All players and the host simulation |
| `localSettings` | Each device | Sensitivity, volume, bindings | Only that device's game |

Tell players what they need before the first download. Set the game's optional `inputs` to a list of complete ways to play. For example, `["keyboard-mouse", "gamepad"]` means players can use a keyboard and mouse together or a gamepad alone. Use `keyboard` for keys alone, `pointer` for a mouse or trackpad alone and `touch` for a touchscreen. List only options that work on every map. Omit the field when the requirements are unknown. GameLobby uses it for advice. It cannot reliably detect every connected device.

Players look for a game by more than its name. These optional fields fill the library and its filters. A field you leave out shows nothing.

| Field | Where | Meaning |
| --- | --- | --- |
| `tags` | Game | Up to eight short words to search for, such as `"Co-op"` or `"Turn-based"` |
| `platforms` | Game | Where you tested the game: `windows`, `macos`, `linux`, `android`, `ios` |
| `minutes` | Game, map or mode | How long an ordinary round takes, such as `[5, 10]` |
| `developer` | Game | Who made it |
| `released` | Game | The first release, such as `"2026-12-31"` |
| `practice` | Map | `true` for a place to try things alone |
| `controls` | Game | The set of controls it starts from: `shooter`, `racing`, `strategy`, `platformer` or `sports` |
| `guide` | Game or map | [What a new player reads first](#write-a-guide) |

GameLobby works out the download sizes, the number of players and the ways to play from the package and the maps.

Each field has an ID, a plain text label and a default. Describe a toggle, a stepped number, a choice with named options or a local key binding. Use a short description when changing the value has a consequence people might miss. An option of a choice can have its own, for example what bots do on that level. Key bindings use physical codes such as `KeyW` and `Mouse0`. Keep Escape free. Put the actions a newcomer needs first. The loading screen shows up to nine bindings. **Preferences** opens with the same nine, the mouse and whatever the player changed.

Some actions last while their key is down, such as walking or showing the scores. Put `"hold": true` on those keys. Nobody can keep a wheel down, so GameLobby then refuses the wheel for them. Leave it out for a jump or a change of weapon.

Use `shared` only in `localSettings`. It identifies the same action across games, even when each game uses its own ID and label. Use each shared value at most once per game. Settings and the panel beside a round show your label in parentheses behind the shared name, such as **Crouch (Slide)**, so let it say what the action is called in your game.

| Kind | Values for `shared` |
| --- | --- |
| Key | `forward`, `back`, `left`, `right`, `jump`, `crouch`, `sprint`, `fire`, `alternate`, `zoom`, `reload`, `melee`, `grenade`, `use`, `next`, `previous`, `lastWeapon`, `scoreboard`, `weapon1` to `weapon9` |
| Number | `sensitivity`, where 1 turns 0.022 degrees per mouse count. `zoomSensitivity`, which multiplies it while zoomed. `fieldOfView`, in horizontal degrees on a 16:9 screen |
| Toggle | `invertY` |

With `controls` and `shared` in place, **Settings → Controls and mouse** has one list for every game of that kind. On the page of your game it stands beside the values your game gets. A player can still choose another key for your game alone, or give the keys of one game to every game of its kind. For each setting your game receives the first of these values that it accepts.

1. The player's value for this game.
2. The player's value for this kind of game. GameLobby moves a number to your nearest step.
3. Your default.

Your game sees ordinary `localSettings` and never learns where a value came from. Only values a player chose are stored. A better default in your next version reaches everyone who left the setting alone. Keep the ID of a setting when you change its default.

- Use the usual key as your default where you can, such as `Space` for a jump. If yours differs, the player sees that your game starts with another key.
- Leave `shared` out for an action that only your game has. It gets a place of its own below the shared ones.
- Two actions can end up on the same key after a change for the whole kind. GameLobby shows this on both rows and offers a free key. On the page of your game that changes your game alone. It never blocks a choice, so let your game handle both actions on one key.
- GameLobby explains the three shared numbers itself. Your `description` of them stays out of sight. Any other one shows as long as it says more than the name.
- Apply changes at once. They can arrive during a round through [`onLocalSettings`](../sdk/index.ts).

For a number, start at `min` and count in positive `step` increments. Both `max` and `default` must fall on a step. With `min: 0.1` and `step: 0.2`, `0.3` is valid and `0.4` is between steps. For very fine ranges, prefer whole units such as milliseconds. Check that adjacent choices stay distinct as JavaScript numbers and pass [`accepts`](../sdk/catalog.ts). Integer `min` and `step` require exact integer values.

Declare shared result columns in `stats`. Add columns for a map’s default rules in `maps[].stats` or for an alternative in `maps[].modes[].stats`. Each entry has an `id` and a short `label`. For example, a racing game can report overtakes on every track and add gates cleared only on a slalom track. The game and the active rules share a limit of 32 distinct stat IDs. Use only a few so the table is easy to read. The results and each player's history use the labels of the mode just played, even after the host picks a different one.

For a percentage, declare `{ "id": "accuracy", "label": "Accuracy", "format": "percent" }`. Send the number `34` for 34%. GameLobby adds the percent sign to the value in results and history. Leave out `format` to show a plain number.

[Build validation](../scripts/manifest.ts) checks the schema, uniqueness, reserved IDs, defaults, ranges and keys. The service validates incoming changes again. Each party remembers player settings per game and the host’s rules from completed rounds. A new selection starts with the last played settings for its game and the last played settings for that exact map and mode. A first visit uses defaults. A configured queue entry keeps its own edits when it moves back in line.

### Write a guide

Tell a new player in a few minutes what they need for the first round. Put the sections in reading order in `guide` on the game. What you write there has to hold in every mode. Put what matters only on one map in `guide` on that map. If the map has `modes`, these sections are about its default mode only. A section has a `title` with a `text`, a list of `entries` or both.

```json
"guide": [
  { "title": "The idea", "text": "Everybody starts with the same armour. Anything stronger lies in the arena." },
  { "title": "Tools", "entries": [
    { "name": "Breaker", "image": "guide-breaker.webp", "text": "For a few steps away.",
      "uses": [{ "key": "fire", "text": "Nine fragments at once." }] }
  ] }
]
```

An `image` is a file in `art/`, like the lobby previews. Use a square picture of 512 pixels with a transparent background. Refer to the local key setting in `uses` so a guide reader can show the player’s current binding even after a remap.

Players open the guide with **Guide** in the library, in the party and during a round. It can stay open beside the game in a window of its own. The sections of the game come first, so put how to play there: the goal, moving, what a player can do and pick up. In a party the part of the chosen map follows. If the party plays another mode there, its `description` and its settings take the place of the map's sections. In the library the parts of all maps follow, each in its default mode and under its name. The guide never shows the `description` of a map, which stands on the page of the game to invite players, so write advice in `guide` and not a second invitation. Pictures are 72 to 96 pixels wide there, so keep their shapes simple.

A choice in the `settings` of the game, the map or the mode gets a section of its own if its options have a `description`. Choices in `playerSettings` and `localSettings` get none. So do not repeat in the guide what bots do on each level. The button appears only when the game or the map has a `guide`.

### Use the roster from the match

The host can reset sides on a new selection, keep teammates together or shuffle at launch. GameLobby remembers a player’s side by its position in `teams`, so order comparable sides consistently. Individual rounds and single-team rounds leave saved sides intact. If a new game has fewer sides, a displaced group moves together. If the original sides return, the group can return to its original place.

Use the actual team IDs in `match.players`, including on a rematch. With shuffle enabled the party sees the draw during loading. The game places bots after GameLobby assigns human players.

### Name the team score

Players and their team can earn points in different ways. If a team scores by winning rounds, put `"teamScoreLabel": "Rounds won"` on the map. The lobby can show **Rounds won 2** for one team alongside a player's 15 points. Keep the label short. Omit it for individual play. The game still sends a number per team in `teamScores`.

### Warn about unequal teams

If a map plays best with equal sides, add `"teamBalance": { "target": "equal" }` to that map. The lobby can warn the party before launch. The warning itself leaves the host free to start. Leave out this field for individual or intentionally asymmetric play.

The usual launch rules still apply. `minPlayers` counts humans. When the minimum is at least the number of teams, every team needs a human before launch. Bots can fill places only after those checks pass. Set a lower minimum if your map supports empty human sides or solo practice.

On a map without teams, add `"fill": "crew"` to the map if the game adds bots to reach a chosen number of players. Name a nonnegative whole-number **game** setting. Zero turns bots off. Cap the total at `maxPlayers` and keep every human. For example, with `crew` set to 6, two friends face four bots. If a third friend joins before launch, three bots join instead. The rule lets the lobby show a count while the seats stay open. The game must create the matching roster.

If the game can fill short teams with bots, name the game setting that controls this. For example, `"teamBalance": { "target": "equal", "fill": "crew" }` refers to the game's `crew` setting. The ID has no special meaning outside this map.

- A toggle enables or disables filling. A nonnegative whole number requests a minimum total number of players, including humans. Zero turns filling off.
- When filling is on, allow at least one place per team and enough places to match the largest team. Round the requested total up to fit equal sides and cap it at `maxPlayers`.
- Add each bot to a smallest team. On a tie, choose the team listed first in the map. Keep the humans where they chose to play. The game creates the bots in the host simulation.

For example, on an eight-player map with four people on one side and two on the other, setting `crew` to six produces a four against four match. With five on one side and one on the other, only two bots fit. The lobby can show the resulting five against three split before the host starts.

## Check a game locally

Run these commands from GameLobby after `npm ci --ignore-scripts --include=dev --include=optional`. Substitute your own game folder and starting map ID.

```sh
npm run check:game -- ../gamelobby-arena --manifest
npm run check:game -- ../gamelobby-arena --sdk --from sluice
```

The first command checks `game.json`, including defaults, player counts and duplicate IDs. It works before the game has a build. For the second, build the game first. GameLobby packages the files in a temporary directory, checks the SDK receipt and reports the sizes of the core and each map before compression. An independent implementation without `loadLast` or a receipt can omit `--sdk`.

**First** counts the game files needed with an empty cache. **Additional** counts what remains after saving the core. With `--from`, it assumes the player has also played that map. Both use the server's gzip representation where available and count identical files once. Each launch also needs the document and file index shown separately. Lobby pages, previews, headers and live traffic are outside these numbers.

Use `npm run --silent check:game -- ../gamelobby-arena --sdk --json` for a script. The full report includes a `warnings` array. The checker points out asset folders outside the package layout and map scripts without a matching ID. Check these messages even if the command succeeds.

A failed check exits with a nonzero status. With `--json`, read `error` from standard output. For manifest validation errors, `pointer` locates the field or group in `game.json`, such as `/maps/0/settings/1/step`. File and JSON syntax errors have no pointer.

The checker parses the browser entries and checks the host module without running either one. It leaves the game list untouched. You still need to review the code and play a round.

## Try your game in a private party

Start with a game you wrote or reviewed. **The simulation runs with the permissions of your computer account.** Use `check:game` alone to inspect someone else’s work. A successful check confirms the package layout and contents. It cannot tell you whether code is safe to run.

Build your game with [the SDK receipt](#build-the-files). Then, in GameLobby, name the folder and the game ID you trust. For example, with a built copy of Arena next to GameLobby, run one of these commands.

```sh
npm run try:game -- ../gamelobby-arena --trust-game arena
npm run try:game -- ../gamelobby-arena --trust-game arena --players 2 --map heliostat
```

The first command prints a local address. Open it in your browser and create a party. Use **Copy link** to bring in more players in other browser windows on the same computer.

The second opens two independent Chrome windows and brings both into the same party. Each has a separate cache, preferences and history. **Player 1** chooses the settings and launches the match. Change a binding for Player 2, play to a result, then switch maps with the party still together. You can ask for one to four automatic players, up to the map’s capacity. Without `--map` the party starts on the first map. You can change it in the lobby.

Add `--verify` to check a built game before inviting anyone. On Windows, [install the headless shell](../README.md#develop-and-test) first. On other systems, install Chrome. Run the following command from GameLobby.

```sh
npm run try:game -- ../gamelobby-arena --trust-game arena --map heliostat --verify
```

This starts two players in headless Chrome. Use `--players` to choose another count within the map’s limits, up to four. It launches twice with the same party. Each player must receive the same match and load only the core and the chosen map. The second launch should reuse all the files. During the first round the check briefly cuts one guest’s connection and checks that they keep their seat. It reports when a solo or very short round skips this step.

The host ends each round after a short check. If the game finishes by itself first, all players must receive the same result. The check waits for each simulation to exit, so an error in `dispose()` also fails the run. The command exits with a nonzero status on failure. Play a full round yourself to check controls, scoring and how the game feels.

For a party with multiple games, append another folder and its own `--trust-game <id>`. The first game supplies the starting map. Finish a round, select **Change game or map** and pick the second game. Check that the same players are present and that the controls and settings belong to the selected game. Switch back to verify that each game kept its own preferences.

The launcher checks the ID and SDK receipt of **every** named game before it starts a host. It uses a temporary build, listens only on this computer and ignores LAN settings. The regular library stays as it was. Press Ctrl+C to stop the host and remove the temporary build. With automatic players, closing all their windows also stops it. Restart the command after rebuilding a game.

## Pack a party for friends

After you test your game, you can make a host for your group without changing the usual library. **Only pack games whose host code you trust.** The host runs that code with your account's permissions. Read the [trust requirements](../SECURITY.md) first.

Build each game with the SDK in this checkout. From GameLobby, name the folders and their expected IDs. The first page shows up to six games in this order. Here is a host with Arena alone.

```sh
npm run pack:party -- ../gamelobby-arena --trust-game arena
```

To include another game, append its folder and `--trust-game <id>`. Every game must pass the same checks as in `try:game`. Packing starts no server. Each run creates a new folder under `parties/` and prints two commands. Use the actual folder name in place of `party-ABC123`.

- Run `node parties/party-ABC123/play.mjs` to play on this computer.
- For friends on a trusted local network, run `node parties/party-ABC123/play.mjs --lan`. Open the address for the network you share. Create a party and send the **Copy link** invitation. Keep the terminal open while you play. Press Ctrl+C to stop.

Guests only need a browser. You can move the whole folder to another host with Node.js 22.19 or later. Run `node play.mjs` there. The folder contains executable code and every map, so share the invitation with players and keep the folder with the host.

To give this set of games its own desktop window, install the desktop dependencies once with `npm --prefix desktop ci --ignore-scripts --include=dev --include=optional`. From the same GameLobby checkout, run

```sh
npm --prefix desktop run package -- --dist ../parties/party-ABC123/dist --out ../parties/party-ABC123/app
```

This builds for the computer you're using and replaces any previous desktop package in that output folder. Quit GameLobby before opening the new copy from the `app` folder. On Windows and Mac, a second launch brings the running copy to the front. On a Mac, use **GameLobby → Quit GameLobby** or Command-Q. The standard desktop shortcut still opens your usual games after you quit the other copy.

## Build the files

A game can use any authoring tools that produce this layout. A browser entry is a self-contained, classic UTF-8 script without a byte order mark. Bundle runtime dependencies. The host module is a standalone ES module.

For each browser entry, bundle to a classic script. With esbuild, use `platform: 'browser'`, `format: 'iife'` and `bundle: true`. Put `await connect()` inside an async function. Top-level `await`, static imports and exports require a module and will fail the package check.

```text
game.json
dist/
  gamelobby.json            build receipt for games using the SDK
  index.html                shared game document
  core.js                   browser engine, controls, shared rules
  core/                     optional shared binary assets
  maps/
    lock.js                 client logic for the map with ID lock
    lock/                   optional private assets of this map
    ridge.js                another map
    ridge/
  art/                      lobby previews and guide pictures named in game.json
  authority.mjs             trusted host implementation for this game
```

Include exactly one `<!--gamelobby-->` inside the body of `index.html`. The loader runs there. Use inline styles and create the game canvas or other elements in the document. Do not include scripts, frames, base URLs, plug-ins or third-party requests.

GameLobby reports download and storage sizes so players can choose what fits. There is no fixed byte limit for a game, a map or its pictures. The JSON report from `check:game` returns `null` for `packageLimit`.

| Part | Files counted before HTTP compression |
| --- | --- |
| Game core | Original HTML, `core.js` and all files under `core/` |
| Each map | `maps/<id>.js` and all files under `maps/<id>/` |
| Each lobby preview or guide picture | One JPG, WebP or PNG in `art/`, separate from the playable download |

Keep the first download small where you can. Check transfer sizes, time to first play and the memory needed to verify, decode and display the assets on your target devices. Move map-specific files out of the core. Split large assets into useful parts so a browser can handle each file and players can reuse the parts that stay the same between releases.

Choose filenames with letters, digits, dots, underscores or hyphens, beginning with a letter or digit. Keep previews useful at thumbnail size. A guest may see them before selecting anything.

Group files that change together. For example, put the sounds for a new weapon in a file of their own if the rest of the sound library rarely changes. The lobby can reuse each unchanged file. It counts a file that several packages use once. If a download breaks, it retries that file once. It can [resume from the last received byte](https://www.rfc-editor.org/rfc/rfc9110#section-14) when the host serves the original bytes. A file served with gzip starts again. The lobby checks the length and digest of the complete file before storing it or passing it to the game.

To change the default library itself, add a reviewed game's ID and source directory to [the build script](../scripts/build.mjs). Only the operator can register a game. Stop the regular host before replacing its build. For a playtest, [pack a separate party](#pack-a-party-for-friends).

### Let the game prepare while files arrive

By default, the lobby verifies all files before it runs the two entry scripts. If an SDK game can prepare the scene while it waits for sound, put the audio files under `core/sound/` and `maps/<id>/sound/`. Add `"loadLast": ["sound"]` to `game.json`. This applies to the matching top-level folders in both packages. Use up to 16 different folder names, each starting with a lowercase letter and containing up to 48 lowercase letters, digits or hyphens. Each name must match at least one file in the core or in any map. The lobby checks this during packaging. This option requires the current SDK build receipt.

The lobby gives the other files priority. Once it has checked those files and both scripts, the game can start preparing. If two paths share identical bytes, the earlier use wins. A call to `session.asset` waits for any outstanding file it needs. Keep independent work in parallel, and handle failures from either part.

```ts
try {
  await Promise.all([prepareScene(), prepareSound()])
  session.ready()
} catch {
  session.failed()
}
```

All files remain required. Play waits for verification and readiness from every seat. A failed transfer still stops the launch. Compare a first visit, a rematch and a change of map on a slow connection before turning this on. Smaller files help on every new device.

## Run one round

Use `"gamelobby-sdk": "file:../gamelobby/sdk"` in a sibling project's dependencies. Bundle the imports from [the SDK](../sdk/index.ts). Games own the interface between their core and maps. Arena's core publishes one function and the selected map calls it with its implementation.

Wrap your game's build in the Node helper from `gamelobby-sdk/build`. Start in a clean output directory. Set `sdk: true` alongside `id` and `root` in the local registration so a missing receipt stops the lobby build.

```js
import { beginGameBuild } from 'gamelobby-sdk/build'

const finish = await beginGameBuild()
await buildGame() // Write the core, maps, assets and host module into dist.
await finish('dist')
```

If your build generates `game.json`, finish writing it before calling `beginGameBuild`. Run the build from the folder containing `game.json` or pass that folder to `beginGameBuild(root)`. The helper writes `dist/gamelobby.json`. GameLobby compares the current SDK, parsed declaration and bundled scripts with that receipt. If you change a team name, a setting or another value in `game.json`, rebuild the game and then GameLobby. Do the same after an SDK change. The receipt ignores whitespace around JSON values in the manifest and treats CRLF and LF alike in SDK TypeScript files. Editing SDK source comments or a bundled script requires a new receipt. The receipt only catches build mistakes. You still need to review the code. An independent implementation can omit the receipt and `sdk` flag when it leaves out `loadLast`.

The package provides TypeScript source. Use a bundler that resolves [package imports](https://www.typescriptlang.org/docs/handbook/modules/reference.html#packagejson-imports-and-self-name-imports), such as esbuild. For the browser, TypeScript's `module: "ESNext"`, `moduleResolution: "Bundler"`, `target: "ES2022"` and the `ES2022` and `DOM` libraries work with strict checking. The simulation can use `import type { AuthorityFactory, Match, Scores } from 'gamelobby-sdk/authority'` without a DOM library. A [compilation test](../tests/packages/sdk.test.ts) exercises both imports in an independent project.

1. GameLobby freezes a new `Match` with a fresh ID, the game and map IDs, an optional mode ID, the active settings, a participating captain and the seated human roster. The lobby starts a fresh sandbox. It fetches only the core and the selected map. Once both entry scripts and their initial assets pass verification, the core runs first, then the map. With `loadLast`, the game can prepare while the last files arrive. The lobby waits for those files to pass verification before it accepts readiness.
2. Call `await connect()` once from the game. Use `session.match`, `session.selfId` and `session.localSettings`. Read binary assets with `await session.asset('map', 'mesh.glb')` or `await session.asset('core', 'sound/jump.ogg')`. Each call returns its own buffer. The path is relative to that package.
3. Register `onMessage`, `onStart` and `onLocalSettings`. Apply live preferences without restarting the game. If preferences changed after the connection opened and before you registered the listener, it runs immediately with the latest settings. Warm up graphics and initialize controls. Call `session.ready()` when play can start, or `session.failed()` on a loading error. The party waits for every seated player. Each has two minutes to show progress and up to ten minutes to finish startup once the files pass verification. [An active download can take longer](networking.md#loading-a-match).
4. The service creates a worker for this match and loads the game's host module. The game can send commands as soon as the `onStart` callback runs. It can run before the first simulation tick. If a command depends on the initial board, wait for that snapshot too. Request pointer lock and resume audio on a user gesture. Releasing the pointer makes the common match controls available again.
5. Send commands with `session.send(bytes)`. Only the host simulation can publish game state. Incoming `onMessage(sender, bytes)` identifies it as `'server'`. The lobby owns the network connection, including short interruptions.
6. The simulation publishes the result. GameLobby removes the frame, stops the worker and shows the scores in the same party. Rematching creates another match ID. After the start, `session.failed()` or an uncaught script error closes the affected frame. That player stays in the party for the result. The host can keep the match running for everyone else. Ending the whole round early returns the party without inventing a winner.

### Offer a spectator view

Set `"spectators": true` in the game manifest only when every map can show a round to someone who joins halfway through. Leave the field out otherwise. Rebuild both the game and the lobby with the same SDK.

Check `session.spectator` before looking up the local player. A spectator has a `selfId` outside `match.players`. Create the camera locally. Register `onStart` and `onMessage`, then call `ready()` as usual. The viewer starts as soon as the game is playing and its own files and scene are ready. Neither a slow viewer nor a failed viewer delays the players.

In the simulation check `output.spectators` before building a view. Call `output.sendSpectators?.(bytes)` once per snapshot. This sends the same bytes to all viewers. Each snapshot can hold up to 16 KiB. The host allows 20 snapshots per second on average and a burst of two to absorb timing jitter. Include enough state to recover after a gap without an acknowledgement. Keep private objectives and hidden hands out of the stream. If watching would give away information that must stay secret, leave spectators off.

Each viewer shares the host's upload capacity with the players. At both limits, each adds 320 KiB/s before transport overhead. A first-time viewer on the local network also downloads the game and map from the host. Keep the stream small and measure it with several viewers, including one who needs those files.

Player broadcasts and private replies go only to players. `session.send` has no effect for a viewer. The [test game](../tests/network/fixture.ts) sends a single byte to viewers and replies to players separately. The [connection test](../tests/network/recovery.test.ts) joins a running round, breaks the viewer's connection and checks that viewing returns with the same result as the players.

### Report a graphics failure

If a graphics device or context is lost and the game cannot recover, release held inputs and call `session.failed('graphics')`. A failure received by the host while the party is loading returns everyone to the lobby. Once play starts, the others can finish and the affected player can stay for the result. GameLobby waits for the affected player’s permission before opening another game in this tab or desktop window. The pause survives a reload if the browser allows session storage. The reason remains local. Keep driver messages and other diagnostics out of the call. For other fatal failures, including a missing capability, use `session.failed()`.

A player waiting for the result can still have a live lobby connection. The simulation may never receive a `disconnect` for that player. Set a [rule for missing input](networking.md#when-a-player-stops-sending-input) in every map that waits for individual players.

### Report preparation

If you can count the work left before the first frame, call `session.progress(completed / total)` as you finish each batch. Use a finite fraction from 0 to 1. Skip the call if there is no useful measure. Give the browser time to draw between batches of heavy work. GameLobby already measures downloads. It waits until the files pass verification to show the latest preparation report, even when preparation starts early.

The SDK rounds down to whole percentages and ignores repeats, steps backwards and values outside the range. Only 1 reports 100%. The lobby sends the party at most one preparation report per second from your device. Once the files are verified, new milestones refresh the idle timeout. They never extend the ten-minute startup limit. At 100% the lobby shows **Almost ready** until you call `session.ready()`. Progress cannot start a match.

### During play

The game receives keyboard focus at the start and when the player closes Preferences or the guide during play. A shooter still needs an explicit click to capture the mouse. Ask for `unadjustedMovement`, so the system adds no acceleration. After each capture call `session.input({ raw })` with whether you got it. GameLobby says so beside the sensitivity. Catch errors when an optional feature is unavailable and provide a fallback. Report a fatal error with `session.failed()`. Avoid putting player names or secrets into exceptions.

The loader verifies SHA-384 digests even when reusing local files. Files are stored by content in IndexedDB when possible. Switching to another library at the same address keeps downloads for games that are temporarily absent. When a game changes, the lobby can discard an older file once no saved core or map needs it. Files saved before the lobby tracked which games use them can remain until you clear them. Browsers can [evict site data](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria). Blocked or full storage falls back to memory.

The release index at `/files.json` groups digest and byte count pairs by game and map. The empty map ID identifies the core. The lobby can check all saved maps against one index without opening a game. Shared files count toward each package that uses them and only once toward the total. Removing a map keeps the core and any files another saved package needs.

The host sends the index digest in the `GameLobby-Files` header on `/cores.json` and each map’s `package.json`. If a host restarts with a different index, reload the lobby before downloading or launching a game.

**Settings → Downloads** shows the amount saved and lets players clear it, or remove one game or map. Saving a game here uses the core inventory at `/cores.json` and requests no map files. Each map in its row can be saved on its own. In the party, **Download now** also saves the selected map. The browser reads the same package descriptor as a launch to count the missing bytes. Neither action runs game code. A player who changes browser or host address may have to download again.

If the party launches during a matching manual download, the lobby reuses completed files and shares outstanding requests. Stopping either operation leaves the other running. When the party changes maps in the same game, the browser drops the old map and finishes the requested core. It waits for a new request before starting the new map. A core download from Settings can serve any map in the game. Launching another game cancels it. Two assets with the same digest and length travel once, even if they have different names in the core and map.

A foreground download leaves room for the launch request on a host with six HTTP connections. Each request can wait up to two minutes for headers, including time in the browser queue. Once the headers arrive, 30 seconds without body data counts as a stall. The browser retries a stalled transfer once and can resume a plain file when the host supports ranges.

The first visit with this version upgrades the download database in place. Older lobbies on the same origin can still play from memory. Reload them to use the saved files.

### Preload the next map during play

Once the browser starts playing or showing the current round, the lobby calls `preload({ gameId, mapId }, kibPerSecond, signal, onProgress?)` from [the package loader](../web/packages.ts) for the next queue entry. Players can change the speed or switch this off in **Settings → Downloads** or in **Preferences** during a round. The desktop app already includes the game files.

Use a whole number from 32 to 2048 KiB/s. Call the controller’s `abort()` if play slows down or the queue changes. The promise resolves when the cache holds the verified core and map. Progress counts decoded file bytes. Preloading never runs game code.

Each page allows one preload. A replacement, a manual save, a launch, clearing downloads or removing that selection cancels it. A preload requested during a manual save or launch rejects with `AbortError`. Completed files remain reusable.

The client requests one file at a time and budgets an extra KiB per request for overhead. The host echoes the `GameLobby-Preload` rate on successful descriptor and asset responses. It paces the response body in slices of at most 16 KiB, counting compressed bytes when it sends gzip. A missing or mismatched echo stops the preload. An HTTP refusal reports its status and stops the preload.

The client retries a dropped or stalled request once after 750 ms. Each attempt has 30 seconds to deliver the first body bytes, including the wait for headers. Each nonempty chunk restarts that clock. A retry starts the file from the beginning. There is no overall deadline.

The relay charges the full decoded size when each request starts, even if the player cancels it. Preloads must leave one release’s bytes and one request per route available on the seat. A release with 4,096 or more routes reaches the request ceiling and disables relay preloads. Other foreground work can still spend the reserve.

The rate limit applies per page. The client verifies each distinct cached file once per preload, including the core. Avoid starting the same preload repeatedly. Hashing large files, other players and network buffering can still affect gameplay.

## Write the host simulation

See [Choose what travels between players](networking.md) for Arena's approach to prediction, the rules for joining and reconnecting, and the limits on each connection.

Export `createAuthority(match, output)` from `authority.mjs`. Its return type is [Authority](../sdk/authority.ts). The party leader controls the launch. The host process runs gameplay for every player, including the leader. A browser may lose focus without becoming the match clock.

- Choose an integer `tickRate` from 1 through 240. The host calls `tick(tick)` with whole steps starting at 1. After a long stall the host bounds catch-up work. Avoid wall-clock gameplay timers.
- In `input(playerId, payload, rttMs)`, use the supplied seat identity. Check message length, values, order, rates and game rules. Calculate movement, hits, inventory, cooldowns and points in the simulation. Never trust a client's score or elapsed time.
- The first input can arrive before `tick(1)`. Initialize state in the factory or queue the command until the first step. Send the first snapshot from `tick`. Output during construction is ignored. Use `output.send(bytes)` to broadcast or supply a player ID for a private snapshot. Design snapshots to tolerate gaps. A player may miss a frame under pressure. Handle `disconnect`, `reconnect` and `dispose` if the game maintains per-player resources.
- Set `computerPlayers` once if the host fills empty positions. The combined roster must fit `maxPlayers`. Use a unique ID matching `^bot-[a-z0-9-]{1,32}$`, distinct from team IDs. Follow the [player name rules](../shared/protocol.ts) including a maximum of 24 Unicode code points. Give each bot a declared team ID in team modes and null in individual modes. Bots can win but never own connections or account history. Use `practice: true` for a training round and finish it with a null winner.
- Call `output.update(scores, teamScores)` for the live lobby scores. The host coalesces these to at most twice a second. Use `output.finish(scores, teamScores, winner, stats)` once. The winner is a player ID, a team ID or null for a draw or practice. Use finite numbers keyed by player or team ID. The optional stats object is keyed by player ID and then by a declared stat ID.

The lobby lists higher player scores first within each team or across the whole field in individual play. The simulation declares the winner separately. In a race you can award placement points for the score and report elapsed seconds in a separate statistic. Omit a finish time for someone who never crossed the line. An explicit `0` is a measured value.

The [wire types](../shared/protocol.ts) separate JSON control events from binary input and snapshots. The lobby adds and removes a 16-byte match UUID header. Inputs contain 1–16,384 payload bytes, snapshots 1–65,536. Batch inputs at a fixed rate such as 60 messages per second, independent of display refresh. The client allows a sustained 90 messages per second and short bursts of up to 30. Inputs can still be dropped during a stall or reconnect. Include sequence numbers and enough recent state to recover from gaps.

The lobby reconnects a lost seat within a short window, currently 15 seconds. The match can continue after a departure if the map still has enough people. Moving party leadership cannot migrate a host process that has shut down.

## Diagnose a stopped match

Start the local browser host with `GAMELOBBY_DEBUG=1` in its environment while developing a game. On a worker failure the host can then report the exception type and the line and column in the **built authority module**. A rejected score can include the position of an unknown stat or the declared stat ID. Use the same build when looking up that location. The diagnostics omit exception messages and player values.

A lobby tab knows the revision of the script it loaded. Changing the host, a game or the application can change that revision. Rebuild and restart the host, reload the browser and repackage any desktop copies together. A [relay](../relay/README.md) must serve that same build. Updating a release between the invitation page and **Join party** can require pressing **Join party** a second time after the page refreshes.

## Verify the integration

Run `npm test` and `npm run test:packages` in this repository. The latter builds two [test games](../tests/packages/fixture.ts), plays both in Chrome and verifies the real requests reaching the host. It checks same-party map changes, cache reuse, damaged files, live settings, scores and teardown.

Then [test your game](playtesting.md) with two devices. Include a cold start, a rematch, a different map and a player who drops out and returns.
