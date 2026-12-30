# First integration

Run Node.js 22.19 or later. Check out gamelobby and gamelobby-arena as siblings. Each repository owns its dependencies. Use TypeScript with strict checks and browser ES modules. The platform owns sdk/index.ts and shared/protocol.ts.

## Browser

The platform entry imports createUI(root: HTMLElement, controls: Controls) from web/ui/index.ts. Return a function (view: View) => void. See web/interface.ts. The platform owns the WebSocket, hash invitation (#join=CODE), rendering the separate game iframe, and forwarding SDK messages. The UI owns its styles, imported from its entry point. During loading and playing, leave the central viewport free for the iframe. The platform sets the iframe to fill the viewport below a 48px UI header. The host can return the whole party to the room. Any member can leave by disconnecting. A rematch starts from results or after return.

## Room service

server/rooms.ts exports attachRooms(server: import('node:http').Server): void. Use ws at /ws. The server sends a full state to each player on changes. Use epoch milliseconds for startedAt. Start with FFA. Let players change teams while in the lobby. Both colors must be represented to launch teams. Support 2–8 players. A party is invite-only. Create a fresh match ID on launch. Freeze the roster for the match. Wait for every game to be ready before starting. Abort cleanly on a loading timeout or disconnect in a match. Keep the remaining party together and promote a new host if necessary.

## Game

Arena imports connect from 'gamelobby-sdk' (local dependency file:../gamelobby/sdk). Use const session = await connect(). Register handlers, then call session.ready() after assets and controls initialize. The lobby releases onStart once all players are ready. Each guest sends inputs only to the host. A host send broadcasts to guests, with no loopback. Sender identity comes from the platform. Keep each data message under 16 KiB and below 60 messages per second per sender. The host reports scores keyed by player ID at most twice per second and calls finish once. The platform owns teardown and results. An interrupted round returns everyone to the room.

Arena builds a self-contained dist/index.html and dist/game.js using browser APIs and bundled Three.js. Use relative URLs, no remote assets, no external requests, no storage, no eval, no inline scripts. HTML can use inline styles. The game runs in an opaque sandbox with scripts and pointer lock. Require a click for mouse capture. The platform handles all network I/O. Only the reviewed Arena package can be served in this milestone.
