# GameLobby

Play [Arena](https://github.com/tumbletoad/gamelobby-arena) in a private browser party with 2–8 friends. One link brings everyone to the room. Pick free-for-all or teams, launch the round and stay together for the next one.

This early playtest accepts one bundled game. Guests need a desktop browser with WebGL 2, a keyboard and a mouse. Joining is free and requires no account. A guest's nickname stays in that browser when local storage is available.

## Set up the host

Install Git, Node.js 22.19 or later and npm on the computer that will serve the lobby. Keep both checkouts in the same parent directory with the names below. Setup installs locked dependencies, tests both projects, builds Arena and copies it into the lobby.

```sh
git clone https://github.com/tumbletoad/gamelobby.git
git clone https://github.com/tumbletoad/gamelobby-arena.git
cd gamelobby
npm run setup
```

## Play with friends

On a trusted local network run `npm start -- --lan`. On Windows you can also double-click **Play on LAN.cmd**. This serves plain HTTP on all IPv4 interfaces. Close the terminal or press Ctrl+C to stop the server.

1. Open the printed address for your private network. A loopback link such as `127.0.0.1` works only on your computer.
2. Enter a nickname and choose **Create party**. Copy the invitation and share it with friends on the same network.
3. Each guest opens the link, enters a name and chooses **Join party**.
4. Choose **Teams** or **Free for all**. With at least two players, choose **Launch**. Wait for the whole party to load.
5. Click the arena to capture the mouse. Move with WASD, jump with Space, shoot with the left button and press Shift to use a collected dash. Hold Tab for standings. Press Esc to release the mouse. See [the field guide](https://github.com/tumbletoad/gamelobby-arena#play-on-summit).
6. After the round the host can choose **Rematch** or **Return to room**.

The party host's browser runs the simulation. Keep its tab active. The lobby server relays messages. It need not run on the same machine as the party host. A player disconnect ends an active round for everyone. The remaining players keep their room and can invite the player back. Restarting the service clears all rooms.

For remote players use an existing private network or an access-controlled HTTPS endpoint with WebSocket support. See [playtest boundaries](SECURITY.md) before sharing. Publishing source code on GitHub does not start a hosted service.

## Test on one computer

Run `npm start` for loopback only. Open the invitation in another window for a second player. The default port is 4200. Set `PORT` to change it or `HOST` to bind a specific address.

After setup, `npm run test:browser` starts a temporary server and drives two isolated Chrome sessions. Install desktop Chrome for this check. Use `npm run test:browser -- --full` to play through the match timer, compare final scores and launch a rematch. Add `--capture` to save local screenshots under `.audit/screens`.

Run `npm run test:browser -- --four --delay` for a four-player check. It delays one guest's WebSocket messages by 45 ms in each direction. This tests that guest's input and the resulting score across four browsers on the same machine. It cannot reproduce a congested home connection.

## Develop

After a change, build Arena first if the game or [SDK](sdk/index.ts) changed. Then run `npm run build` here and restart the service. Run `npm test` in each checkout for its tests. The [integration contract](docs/integration.md) covers the experimental message flow.

[Vision](VISION.md) · [Roadmap](docs/roadmap.md) · [MIT license](LICENSE)
