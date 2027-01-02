# GameLobby for the desktop

An Electron window around the lobby. It runs the lobby server on the player's own computer, shows its page and can join a friend's host.

## Run, package and test

Start with [Build from source](../README.md#build-from-source). It names the tools you need and puts Arena's checkout beside this one. With both in place, `npm run setup:desktop` in the repository root tests and builds the two projects and packages this app.

For a quick update on Windows, follow [the play shortcut instructions](../README.md#build-from-source). The shortcuts build in a temporary directory, so a fresh checkout still needs its development dependencies.

For development, run `npm run setup` or `npm run setup:desktop` at the root before these commands. The packaging tools need the root dependencies as well as `dist/`.

```sh
cd desktop
npm ci --ignore-scripts --include=dev --include=optional
npm start             # run from source
npm run package       # runnable folder in out/, or the one after -- --out
npm test              # drive the real app
npm run test:package  # the same tests against a packaged build
npm run icon          # redraw the icon files after editing icon/icon.svg
```

The app takes only the files of that release from the root's `dist/`. It stops when they are incomplete, or when the lobby, server or relay here changed since. It cannot see later changes to a game. So after a change to Arena, run `npm run build` in its checkout and then in the root. After a change to the lobby, only the root needs it. Only one build or package of the app runs at a time. A second one stops with a message.

### A steadier host on Windows

A host advances a 120 Hz round with JavaScript timers. On Windows those often wake late and then take two steps at once. A small program of our own, [native/timer.c](native/timer.c), can wake the round on time:

```sh
npm run package -- --with-timer
npm run test:timer            # check such a package
```

This needs 64-bit Windows, the C++ x64 tools of Visual Studio or its Build Tools, and a Windows SDK. The build uses your local tools. Ordinary packages need no compiler.

When you update a copy with the timer, **Update GameLobby.cmd** compiles the helper again from the new sources. If compilation fails, the previous copies stay in place. To switch to the standard clock, run `npm run update:play -- --without-timer` from the GameLobby root.

- **What it gives.** In our tests on one computer, with two players and four bots, 99 percent of the updates arrived within about 17 ms of the one before. With JavaScript timers that was 31 ms.
- **What it costs.** In the same tests the host used 1 to 5 percent more of one processor core for a running round. The program itself takes about 0.5 MB of private memory.
- **How it stays contained.** The package holds the size and digest of the file it was built with. The server looks in the app's own `resources` folder only and starts nothing that differs. The program takes no input, opens no files or connections, and ends with the round. It only says when to look at the clock, never how far the round has come.
- **When it runs.** Only in a 120 Hz round of the party made in this app. If it is missing, changed or late, the round goes on with JavaScript timers.

### What the tests need

The tests need no lobby build and no Arena. They use `playwright-core` and `ws` from the root `node_modules`, so run `npm ci --ignore-scripts --include=dev --include=optional` there first, and their own small lobby in `tests/lobby`. On Windows they also need [PowerShell 7](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-windows) (`pwsh`). The Windows PowerShell that comes with the system is not enough. There they run on a private desktop, so no window appears and nothing takes focus. Elsewhere the window stays hidden and the fullscreen test is skipped. Everything listens on 127.0.0.1.

### Environment variables

| Variable | Use |
|---|---|
| `GAMELOBBY_HIDDEN=1` | Never show the window, enter fullscreen or open a browser |
| `GAMELOBBY_PORT` | Lobby port. Default 4200, then 4202, 4203 or any free port |
| `GAMELOBBY_SHARE_PORT`, `GAMELOBBY_SHARE_HOST` | Where sharing listens. Default 4201 on all IPv4 interfaces |

## How a friend joins

1. Create a party and turn on **Open to your network**. The first time, Windows may ask whether GameLobby may use the network. Allow it for private networks only.
2. Send the link from **Copy link**. It holds this computer's address, for example `http://192.168.1.20:4201/#join=ABCDEFGH`.
3. A friend on the same network opens the link in a browser, with nothing to install. Or they paste the whole link under **Join a friend** on the **Party** page of their own app, which needs the same build with the same games. If it differs, the app says so and offers **Open in browser**, where the party works with the host's own files.

A browser on such a link has no WebGPU, because plain HTTP is not a [secure context](https://developer.mozilla.org/en-US/docs/Web/API/GPU). Games then use WebGL 2. The desktop app has both.

A computer can be on several networks, for example by cable, Wi-Fi and a VPN. The app then shows a **Network for link** list above the link and starts with the likeliest one. Pick the network your friend is on, and copy the link again. Two connections to the same network count as one. Adapters of virtual machines are only listed when there is no ordinary network.

The list only changes the address in the link. It does not limit who can connect. While **Open to your network** is on, GameLobby listens on every IPv4 network of this computer, including a VPN and networks the list leaves out, as far as the firewall allows. To listen on one address only, set `GAMELOBBY_SHARE_HOST` to it before you start the app.

If a friend gets no answer, check that both are on the same network and not on a guest network that keeps devices apart. The link does not work across the internet.

Turning sharing off lets connected players finish the match. Turn it back on before launching another match with those friends. Their browsers need to reach this computer again to load the game, even if they already have the map.

### Over the internet

This is an experiment, and off for everyone without a relay: a small service that you or somebody you trust runs. Its operator gives you an address and a key. Put them in `internet.json` in the app's data folder and start the app again. On Windows that is `%APPDATA%\GameLobby`.

```json
{ "origin": "https://games.example", "key": "43 characters from the operator" }
```

A party you made then shows **Invite over the internet**. Each **Copy one-use link** lets one friend in through a browser, within ten minutes. Sharing ends after two hours, unless you renew it. Friends who came this way leave when it ends. Nobody else notices.

## Trust model

- **The window only shows this computer's lobby.** The page and every game come from `http://127.0.0.1`. A friend's host supplies messages, never code. Other navigation, popups and requests are refused.
- **The guide is the only other window.** The page may open one blank window by the name `gamelobby-guide` and draws in it. That window gets no preload and no bridge. It cannot open windows or go to another address. It closes when the lobby closes or loads again. Its size and place are in `guide.json` in the app's data folder.
- **The server listens on loopback.** Sharing opens a separate listener that forwards TCP to it. Turning it off stops new connections and keeps current ones, so remove a player to end theirs. It is plain HTTP and by default open on every IPv4 network of the computer, so share only when you trust them all.
- **One friend at a time.** The app reads `/revision.json` from the host in an invitation without following redirects and compares it. An older host has only `/catalog.json`, which holds the same revision. Only then may the page open `/ws` on that host. A document's policy cannot change after it loads, so it admits `ws:` and `wss:`, and the main process refuses every address but the friend's. Leaving or reloading ends the permission. The comparison shows that both sides run the same build. It does not prove who answers, so only open invitations from people you trust. If the builds differ, the page may ask to open the invitation in the system browser. It cannot name an address: the main process opens only the one it just checked.
- **A relay sees what passes.** Its operator can read names, IP addresses and match data, and both sides read that before they start. The key stays in the main process and the server. The page never sees the key or a link, and a link goes only to the clipboard. Only the app's own page can open a party to a relay, never a guest on the network.
- **Games get nothing.** The bridge exists only in the page itself. The main process checks the sender and the arguments of each call. Of all web permissions only pointer lock and fullscreen are granted. The app takes WebRTC away from the page and the game, because a policy cannot forbid it and it opens ports on the network. This prevents accidents, not intent: a game could still reach it through a blank frame of its own, and in a browser it is simply there. Only include games you reviewed.
- **The app keeps your choices, not the address.** The port can change, and browser storage belongs to a port. So your name, settings, key bindings and rounds are in `saved.json` in the app's data folder. The history starts off and records only after you turn it on in **History**. That choice is a file of its own, `history-on`. If either file is missing or damaged, nothing is recorded that you did not ask for. **Clear history** also removes what earlier versions left in the app's browser storage under other ports, with any settings that never came along. While the list is empty, **Clear old data** does the same. It is always there, because the app cannot tell whether an earlier version ran since under another port. A version from before this change does not know these files: it starts fresh and keeps a history until you turn that off. Its own **Clear history** reaches only the port it runs on, so clear in the current version. If a clear is interrupted after the app saved your request, it tries again the next time you open it.
- **Packages resist tampering.** The [fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) turn off `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and `--inspect`. [ASAR integrity](https://www.electronjs.org/docs/latest/tutorial/asar-integrity) covers the app and the lobby on Windows and macOS. Builds are not signed, and someone who controls your account can still replace the whole folder or attach a debugger to the page.

Based on Electron's [security checklist](https://www.electronjs.org/docs/latest/tutorial/security), [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process), [webRequest](https://www.electronjs.org/docs/latest/api/web-request) and [title bar](https://www.electronjs.org/docs/latest/tutorial/custom-title-bar) documentation.

## Window buttons

The guide has the ordinary title bar of the system. It is a window beside the lobby, not on top of it, so on a second screen it stays in view during a match in fullscreen.

In fullscreen Windows draws no window buttons. In a windowed match they are invisible and appear under the cursor in the top right corner, because Electron has no call to remove them.
