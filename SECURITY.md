# Private playtest boundaries

Only run builds you and your friends trust. Anyone who can reach a direct host can create a room. A link is an invitation, and anyone you forward it to can try to join. Use a nickname. The service keeps parties and scores in memory. GameLobby can save your name, preferences and verified game files on this device.

**History** can keep up to 50 completed rounds locally. In the desktop app, turn on **Keep a history** to save future results. This starts off even if a previous version saved rounds automatically. In a browser, recording starts on and each site keeps its own history. Turning recording off keeps past results. When results are visible, choose **Clear history** to delete them.

Earlier desktop versions kept data separately for each local port. Old results or settings can appear when the app returns to a port it used before. **Clear history** also removes data left on other ports, including settings the app has yet to import. Your current desktop settings stay in place.

## Before opening a party

- Use the default loopback address for solo practice. In the desktop app, **Open to your network** enables sharing. In the browser version, `npm start -- --lan` listens on all IPv4 interfaces. Both serve plain HTTP. Use them only on a trusted network. Keep the firewall closed to public networks.
- For remote friends, use an existing private network or an access-controlled HTTPS endpoint. A reverse proxy must support WebSocket upgrades and preserve the original Host header. Keep the game service behind it. The service accepts literal IP addresses and localhost by default. Set `GAMELOBBY_HOSTS` to a comma-separated list of exact additional DNS names, without ports, if the proxy uses them.
- Turning off **Open to your network** closes the local listener to new guests and lets current players finish. Stop the host to end every connection. Guests need no incoming connections.
- A [private relay](relay/README.md) is optional. Only the original desktop host can enable it for that party. A guest needs an unused invitation to join. Treat both the link and its clipboard history as private. The operator terminates TLS and can see addresses, names, credentials, scores, file requests and game traffic. **Stop internet sharing** revokes these invitations and disconnects those guests immediately. It cannot remove files already downloaded.
- Plain HTTP offers no protection against someone changing traffic on the network. A matching catalog revision helps prevent version mismatches. It cannot authenticate a host. Never treat a player-run result as proof for rankings, money or rewards.

## What runs where

**Build and host.** The registration list is part of the reviewed source. The build checks the schema, files, sizes and exported simulation entry. It never accepts a registration from a guest. Read the scripts, dependencies, assets, map logic and host code before building or updating. A build script and a game simulation can run with your operating system privileges.

**Local development.** The [private test launcher](docs/integration.md#try-your-game-in-a-private-party) stages one SDK game outside the regular build. Only the person running the command can select its folder and supply the expected game ID. The host listens on loopback only. The ID and SDK receipt help catch mistakes. Neither proves authorship or limits what the simulation can do. For an unfamiliar game, start with `npm run check:game`, which does not execute its scripts.

A [Node worker](https://nodejs.org/api/worker_threads.html) gives a match its own execution thread. It can still access local resources. A match can use only its registered game module. The service supplies the seat identity and checks the match ID, rates, message size and reported results. Game code must validate inputs and decide which actions are legal. A player running a modified host can still cheat.

**Browser.** A browser visitor trusts the lobby page served by the host. A game runs in a new [sandboxed frame](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox) with an opaque origin, scripts and pointer lock. A [content security policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox) restricts scripts to the loader, core and selected map by digest. Local assets and workers can use blobs. Lobby code checks SHA-384 digests against the current package descriptor before handing over the files.

The lobby gives the game a private message port, the match roster, public settings and that player's device preferences. Keep secrets out of all game fields. A game has no reason to receive a party code, seat token or other players' local preferences. The frame and its channels last one round.

**Desktop.** A joined desktop app loads code from its own local build. The invited host supplies a catalog revision and game messages. Treat those messages as untrusted. Keep the [desktop bridge](desktop/README.md) confined to the lobby page and follow [Electron's security guidance](https://www.electronjs.org/docs/latest/tutorial/security) when adding capabilities.

## Before accepting submissions

A sandbox limits ordinary access to storage, the surrounding page and network requests. It cannot guarantee that arbitrary code is safe or that a game will use a reasonable amount of memory, GPU time or bandwidth. There is no public upload endpoint. Do not run a community submission on your own machine to see whether it is safe.

Opening submissions will require isolated builds and simulations, immutable artifacts, independent origins, resource limits, explicit capabilities, reviewed updates and a way to revoke a release. Treat the ability to list a game, run it and feature it as separate decisions.
