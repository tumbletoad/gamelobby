# GameLobby

Get a group into the same game with one invitation. GameLobby is a desktop app, a browser lobby and an open SDK. One player runs the host. Anyone with the link and a supported browser can join for free, without an account or installation.

The first game is [Arena](https://github.com/tumbletoad/gamelobby-arena/tree/main), a fast shooter for one to eight players. Everyone starts with the same equipment. Practice alone, fill empty places with bots or invite friends. Play on a computer with a keyboard, mouse and a graphics adapter that supports WebGPU or WebGL 2.

> **Windows playtest** — One Windows PC logged repeated graphics driver timeouts during Arena matches. We’re investigating the cause. If your display freezes or the driver resets, stop playing on that PC. Please don’t retry to reproduce the problem.

**Played an earlier build?** Update both projects and [rebuild your saved copies](#build-from-source) before playing again. An earlier Arena loader could run out of memory if graphics recovery interrupted startup. The Windows play shortcuts reuse the last build.

If setup reports an incomplete existing folder, rename that folder as a backup and run setup again.

## Join a friend

Open the invitation in a desktop browser, choose a nickname and select **Join party**. For a local network invitation you can also paste the link into **Join a friend** on the **Party** page of a matching desktop build. A one-use internet invitation opens in a browser and lasts at most ten minutes.

If GameLobby says a round is underway, leave the invitation open. It will try again for you. Waiting keeps your link unused, but someone else can still take the last place. If the link expires, ask your friend for a new one. If your connection drops after you join, keep the tab open. GameLobby tries to reconnect for 15 seconds. Refreshing loses your seat.

After each match you return to the same party. Your controls stay with you when the map changes.

While your friends gather, select **Download now** in the browser party to save Arena and the chosen map. The size shows how much space the missing files need on this device. The download can be smaller. To save only the common game files, use **Settings → Downloads**. Browsing maps only loads their descriptions and previews. The desktop app comes with the game and maps.

## Start a party

1. Open **Party** and select **Create party** to gather friends before choosing a game. If you already have a game in mind, select **Create party** on its card in **Games**. Choose a nickname when asked.
2. To invite friends on the same private network, turn on **Open to your network** in the desktop app and select **Copy link**. The host can choose **Change map**. When the library includes several games, the button reads **Change game or map**. The host sets the match rules. Each player can change their own controls.
3. Check who has a place. **Sit out** keeps you in the party. Use **Join round** when a place opens, or ask the host to move you. The host can select **Launch** even when sitting out. Only players in the round need to load the game. For your first solo game keep the default bots.
4. Click the game to capture the mouse. If your browser refuses, press Enter to use the free mouse controls. Move with WASD, jump with Space, slide with Left Shift, fire with the mouse, use the Ram with E and throw a charge with G. Hold Tab for standings. Press Escape for the lobby bar and **Preferences**. See [Arena's controls](https://github.com/tumbletoad/gamelobby-arena/tree/main#controls).
5. After the round, compare scores, choose **Rematch** or pick another map. Everyone in the party can add a game to **Up next**. The host keeps the order and can let the next round start automatically. In a browser the next map downloads slowly while you play or watch. Change the speed or turn it off in **Settings → Downloads** or in **Preferences** during a round. Friends without a place can watch a game that offers it, also when they join halfway.

### Choose a mode and teams

For a first round, leave **Mode** on **Map default**. On Sluice that means working the pumps. For a straight fight on the same map, select **Change mode** and pick **Deathmatch** (free-for-all) or **Team deathmatch**. There’s no second copy of the map to download. The party keeps your choice across maps and games. If a map lacks that mode, you’ll see what it plays instead.

The host can change **Teams** on the **Match** tab.

- **Reset on each map** assigns sides when you change the map or mode. Friends can swap sides before launch.
- **Keep the same** lets you set up two teams once, play an individual round and get your teammates back for the next team game.
- **Shuffle each match** draws sides at launch, including rematches. Check who’s with you on the loading screen.

### History and hosting

The desktop app saves results when you turn on **History → Keep a history**. Browsers start with history on for each site. Each keeps up to 50 rounds. Use **Clear history** in the current version to remove them. In the app, this also removes older results and settings that the app hasn’t imported yet. If the app shows an empty list, choose **Clear old data**. **Settings → Downloads** clears game files separately.

Keep the host running. One simulation worker per match handles all players. Party leadership can transfer if a player leaves. If the computer running the service shuts down, its rooms disappear.

### Friends on different networks

The desktop app has an optional [internet invitation service](relay/README.md) for private groups. You need a trusted operator serving the **same release** over HTTPS. No public operator comes with this project. Configure the [desktop app](desktop/README.md#over-the-internet) once, create a party and choose **Invite over the internet**. Copy a separate one-use link for each friend. You can leave local network sharing off.

The operator serves the game files and can see the game traffic. Your computer runs the match. Sharing lasts two hours unless you renew it. Stopping it disconnects internet guests immediately. People already playing on the local network can continue.

This playtest includes only reviewed, bundled code. There is no public matchmaking service, upload endpoint or payment requirement. Read [the playtest boundaries](SECURITY.md) before sharing.

## Build from source

Install Node.js 22.19 or later and npm. Use the main branch of both projects. With Git, run the following commands in an empty folder.

```sh
git clone https://github.com/tumbletoad/gamelobby.git
git clone https://github.com/tumbletoad/gamelobby-arena.git
```

You can also download the [GameLobby ZIP](https://github.com/tumbletoad/gamelobby/archive/refs/heads/main.zip) and [Arena ZIP](https://github.com/tumbletoad/gamelobby-arena/archive/refs/heads/main.zip). Extract both archives. Rename the folders that contain `package.json` to `gamelobby` and `gamelobby-arena` and place them next to each other.

On Windows, open the `gamelobby` folder and double-click **GameLobby.cmd** for the app or **Play on LAN.cmd** for a browser host. Each shortcut builds its first copy in a temporary folder. It uses the checked-out commits or the extracted files and leaves your development dependencies alone. Later launches open the saved build.

On macOS and Linux, run `npm run setup:desktop -- --play` in `gamelobby/`, then open the app in `desktop/out/`. For a browser host, run `npm run setup -- --play` followed by `npm start` in `gamelobby/`.

Play shortcuts and updates type-check both projects and verify the host, simulation and downloadable files before saving a build. Development setup also runs the test suites.

**To update a saved build**, close the app and stop the LAN host with Ctrl+C. Get the latest commits in both checkouts. Double-click **Update GameLobby.cmd** or run `npm run update:play` in `gamelobby/`. This rebuilds whichever copies you have from both local commits, keeps the old ones in `.audit/previous-*` and leaves your development dependencies alone.

If you use ZIPs, extract both into fresh sibling folders and use the normal play shortcuts there.

To compare two desktop copies, open **Settings** and check the seven characters after **build**. This is a short version of the ID for the lobby and its game files. The app checks the full ID when joining. If they differ, a friend can still open the invitation in a browser.

For development, close tools using these dependencies before running setup. Setup installs the locked tools and platform binaries without running dependency install scripts. It tests both projects, builds Arena and packages the lobby.

```sh
cd gamelobby
npm run setup
```

### Desktop

Hosting starts on your computer only. Turn on **Open to your network** when you want to share.

On any supported desktop, `npm run setup:desktop` in `gamelobby/` builds the complete app from both checkouts. If you already built the lobby with `npm run setup`, only the following steps remain. Keep the whole output folder together.

```sh
cd desktop
npm ci --ignore-scripts --include=dev --include=optional
npm run package
```

On Windows open `desktop/out/GameLobby-win32-x64/GameLobby.exe`. To run directly from source use `npm start` in `desktop/`. See [the desktop guide](desktop/README.md) for ports, sharing and tests.

### Browser host

From `gamelobby/` run `npm start` and open the printed address to play on one computer. Loopback links work only on that computer. The default port is 4200. Use `PORT` to change it or `HOST` to bind a specific address.

For a trusted LAN use `npm start -- --lan` or double-click **Play on LAN.cmd** on Windows. The service listens on all IPv4 interfaces over plain HTTP. Open the address for the network you share with friends, usually Wi-Fi or Ethernet. Then create a party and copy its link. The launcher lists VPNs and virtual adapters separately when it recognises them. Press Ctrl+C to stop the service.

For remote friends use a private network or an access-controlled HTTPS endpoint as described in [SECURITY.md](SECURITY.md).

WebGPU needs a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts). Loopback, HTTPS and the desktop app can use it with compatible hardware and drivers. Arena uses WebGL 2 for plain HTTP on a LAN.

## Make a game

Start with the [SDK and protocol](sdk/README.md). It links the [manifest schema](sdk/game.schema.json), [browser interface](sdk/index.ts) and [host interface](sdk/authority.ts) to the corresponding source in Arena. The [integration guide](docs/integration.md) covers packaging and the [networking guide](docs/networking.md) covers input and state updates.

A game supplies a core and individual maps. Each map can offer several [ways to play](docs/integration.md#offer-more-than-one-mode). GameLobby presents the setup and runs one selected map at a time. Use the local launcher to check your own game with two players before adding it to a library.

## Develop and test

Stop the browser host before rebuilding. If Arena or the [SDK](sdk/index.ts) changed, run `npm run build` in Arena first. Then run `npm run build` in GameLobby. Repackage the app to test a new desktop build.

On Windows, install the matching Chromium headless shell after installing dependencies or updating Playwright.

```sh
node node_modules/playwright-core/cli.js install chromium --only-shell
```

The automated Chromium checks use this shell on Windows so a game can capture and release the mouse without moving your desktop pointer. They ignore `BROWSER_CHANNEL` there. Other systems default to installed Chrome. Interactive `try:game` sessions still open Chrome.

| Run in GameLobby | Coverage |
| --- | --- |
| `npm run check:game -- ../gamelobby-arena --sdk` | [Check a game](docs/integration.md#check-a-game-locally) and measure the files a guest downloads |
| `npm run try:game -- ../gamelobby-arena --trust-game arena --players 2` | [Try your own SDK game](docs/integration.md#try-your-game-in-a-private-party) with two Chrome players on this computer |
| `npm run pack:party -- ../gamelobby-arena --trust-game arena` | [Create a separate host](docs/integration.md#pack-a-party-for-friends) for a selection of games you trust |
| `npm run try:game -- ../gamelobby-arena --trust-game arena --verify` | [Check two launches](docs/integration.md#try-your-game-in-a-private-party), a guest reconnect and file reuse in headless Chrome |
| `npm test` | Schema, packaging, parties, simulation and networking |
| `npm run test:app` | Live lobby flows, settings, [optional account sync](relay/accounts/README.md#in-the-app), invitations, recovery, local history, confirmations and slow loading |
| `npm run test:network` | Browser transport interruption, resumption, host transfer and a background tab |
| `npm run test:relay` | Two guests, release changes and reconnection over a temporary local HTTPS relay |
| `npm run test:accounts` | [Optional local accounts](relay/accounts/README.md), preference sync between two browser contexts, stale writes and sign-out |
| `npm run test:internet -- --fixture` | Desktop and Chrome through the relay, including a guest who waits for a round to finish, renewal, rematch, release change and stop |
| `npm run test:internet` | Invitation, full Arena round, renewal and recovery with the staged build |
| `npm run test:packages` | Two games, separate maps, interrupted downloads, a browser restart and a map update that keeps the rest cached |
| `npm run test:browser` | Two Chrome sessions, the host confirming guest movement after Go, a live key change and a visit to every map that fits the party |
| `npm run test:browser -- --full --capture` | Finish Heliostat, compare results, try a rematch and save screenshots under `.audit/screens/` |
| `npm run test:browser -- --tour` | Play each compatible map to the end at its shortest settings, compare the map's own statistics and rematch without downloading anything again |
| `npm run test:browser -- --four --delay` | Four seats with 45 ms of added delay each way on one guest |
| `npm run test:browser -- --together --delay --mbps=100 --upload=50` | Three guests follow an invitation at once and share the host’s upload. Add `--ahead=10` to start downloading ten seconds before Launch. |
| `npm run test:browser -- --http` | The plain HTTP rendering path on a local test hostname |
| `npm run test:soak` | Four scripted Arena clients on real sockets, each compatible map, lost connections and a change of leader |
| `npm run test:soak -- --players=8 --rounds=6 --complete` | Play each match to its conclusion. Check the same results reach all eight players |
| `npm run test:soak -- --players=8 --delay=45` | Add 45 ms both ways on every connection and measure the resulting latency, snapshot gaps and recovery |
| `npm run test:soak -- --delay=0,25,55,90` | Put four players with different link delays in the same match and rotate the leader |

Map rotations skip maps outside the party’s player range. Pass `--map=heliostat` to `test:soak` to exercise a particular map. A map you name must accept the requested number of players.

The browser checks start temporary loopback hosts. Both `test:internet` commands need dependencies installed in `desktop/`. On Windows they also need PowerShell 7 (`pwsh`). Their temporary certificates apply only to the test processes. They leave the system trust store and clipboard alone. Four game windows can put considerable load on one PC. Test with friends on separate devices before drawing conclusions about play over a real network.

The soak test reports per-round peak resident memory sampled once a second, CPU time as a percentage of one core, and aggregate traffic in kilobits per second. These measure the host and its simulation workers. Traffic counts WebSocket data at the TCP stream, excluding packet headers. The p99 gap is the interval between incoming game messages for each seat, including reconnections. Host scheduling can add to the requested delay.

[Playtest guide](docs/playtesting.md) · [Vision](VISION.md) · [Integration contract](docs/integration.md) · [Roadmap](docs/roadmap.md) · [MIT license](LICENSE)
