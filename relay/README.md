# Internet invitations for a private playtest

GameLobby works without an Internet service. The optional relay lets **one enrolled desktop** invite browser guests to **one party** using **one reviewed release**. The desktop still runs the room and simulation. The relay supplies the matching browser files and forwards the game traffic. The desktop makes outbound connections only.

This is an experimental path tested on loopback. No public operator is provided. Packaging a release does not authorize distribution of that release or any of its games.

## Before sharing

Choose an operator the players trust. TLS ends at the operator on both connections. The operator serves the page and can read addresses, invitation and seat credentials, player names, settings, game packets, scores and file requests. The operator and desktop owner can affect play. A revision match checks compatibility. It cannot prove the desktop is unmodified.

Keep the operator on its own HTTPS origin. Give it a certificate and private key for that exact host. It must see actual client addresses and forward WebSocket Ping and Pong between the desktop and each guest. A proxy that groups all players under one source address can trigger shared limits. An intermediary that answers Ping changes the measured latency. The service expects direct TLS.

Do not collect request bodies, headers, raw WebSocket frames, player data or clipboard contents. Protect the operator settings, certificate key and desktop settings from other users. Anyone with an unused link can be its first guest. A link contains a secret in the fragment, which the page removes on arrival. Clipboard history and forwarded messages can still hold the original.

## Prepare a matching release

[Get both source folders](../README.md#build-from-source). For Arena, run `npm run setup:desktop` in the GameLobby root, then `npm run package:relay` there without rebuilding. Setup installs the development dependencies, builds Arena and the lobby, and packages the desktop. The Windows play shortcuts install dependencies only in a temporary directory.

`npm run package:relay` prints the full catalog revision and creates a fresh directory under `relay/out/`. Use the desktop packaged from the same `dist/`. A separate rebuild can change the revision.

The operator needs only the new directory, containing `relay.mjs`, `catalog.json`, `routes.json` and `site/`. Keep its contents together and read-only while running. The host, worker and game authority modules stay on the desktop. Never point a general static server at a build directory.

## Operator settings

Generate 32 random bytes with a cryptographically secure generator and encode as unpadded base64url. The result has 43 characters. In Node the expression is `randomBytes(32).toString('base64url')` using `node:crypto`. Give the enrolled desktop the origin and this key privately. Never place the key in a URL, a command line or the release.

Save a UTF-8 JSON file **outside the release and repository**. All five fields are required. The following shape uses loopback and placeholders.

```json
{
  "origin": "https://127.0.0.1:9443",
  "bind": "127.0.0.1",
  "key": "<private enrollment key>",
  "certificateFile": "<absolute path to PEM certificate chain>",
  "privateKeyFile": "<absolute path to PEM private key>"
}
```

- `origin` is the canonical HTTPS origin with no path, trailing slash, credentials, query or fragment. Omit the port for 443. Other ports must be explicit and nonzero.
- `bind` is the literal IP address of the operator interface. Loopback reaches only the same computer. There is no automatic public listener or address discovery.
- Each settings or PEM file must be at most 64 KiB. Use a valid certificate trusted by both the desktop runtime and the browser. The disposable test certificates are confined to the automated tests.

Start the operator with `node relay.mjs "<absolute path to the settings file>"` in the release directory. It reports its origin on success. Stop with Ctrl+C. A restart loses all active parties, invitations, cookies and guest routes on that operator. Renewing a certificate, changing builds or rotating the enrollment key requires a planned stop. Finish the current round first.

## Enroll and host

Place `internet.json` in the GameLobby desktop application's user data directory. It contains only the same two strings.

```json
{
  "origin": "https://127.0.0.1:9443",
  "key": "<private enrollment key>"
}
```

Restart the desktop. A missing or invalid file hides the feature. Enrollment alone makes no connection. Remove the file and restart to disable it. To retire a leaked enrollment key, stop the operator and replace it on both ends.

1. Create a party on the enrolled desktop. Turn on Internet sharing in its invitation controls. Only the original local creator can do this. A new captain cannot inherit the publication.
2. Copy one link for each friend. Each link expires within ten minutes or at the original sharing deadline, whichever comes first. The desktop shows unused links and their expiry times. An unused link occupies an offer until it expires. A direct guest can still fill the party.
3. The guest opens the link, enters a name and selects Join. The operator grants a short-lived connection ticket and a separate cookie for release files. The link is used once the desktop assigns a seat. A refused name, full party or round already in progress can be retried while the invitation remains valid. An abandoned ticket can keep a link busy for 30 seconds.
4. Sharing lasts two hours. An explicit renewal sets a new two-hour window without disconnecting the party or extending any outstanding link. Starting a match never renews automatically. Stop sharing to revoke every link and remote seat, or remove one guest from the lobby. LAN sharing has separate controls.

## Recovery and limits

A temporary guest interruption can recover the same seat within the host's 15-second grace. The browser needs both its in-memory relay key and the desktop's rotating seat token. A reload loses those credentials. Ask the owner for a new link. The release cookie alone cannot join a room. Already downloaded files cannot be recalled.

When a guest presses Join, the browser sends its build revision with the invitation. A mismatch reloads the page with the same link so the guest can press Join again. The operator grants no access and leaves the link unclaimed until the versions match. A guest already connected to the desktop when a link expires can finish that join within the original eight-second handshake window. An expired sharing session ends every guest connection immediately.

Owner departure, expiry, an operator outage or a broken publishing connection ends Internet access. The remaining direct players keep their party. Normal game rules still apply if a departure leaves too few players or interrupts loading. A restart never silently publishes the party again.

The relay allows up to 32 Internet guests per publishing desktop, including pending invitations. A party holds up to 64 members across all connections. The selected map limits who plays each round. Several players at one address share connection and admission budgets. Each guest stream has a sustained input allowance of 256 KiB/s and output allowance of 1 MiB/s, with separate burst limits. Excess desktop snapshots can be dropped. A guest that exceeds the input budget can lose the connection. The room also enforces its normal input and packet limits. The operator pays for outbound release downloads as well as gameplay. Count a cold download for each browser without cached files. There is no built-in public hosting, billing control or external denial-of-service protection.

Guests at one address can download the same release together. Public pages, admission requests and refused routes share an allowance of 100 requests per second per address, with a burst of 1,000. Each admitted seat has a separate allowance for private files. A GET or HEAD costs one request, with 100 replenished each second. The burst is three times the number of routes in the release, with a minimum of 1,000 and a maximum of 4,096. A release with thousands of small files can still reach this limit. Group related assets before publishing if a cold download returns HTTP 429.

Each seat can have 12 downloads in progress. GET also counts decoded bytes against three copies of the release, replenished at 256 KiB/s. Multiple guest tabs in a browser can draw on any of their live seats. Reconnecting keeps the remaining allowance.

## Check the path locally

Run `node --import tsx --test --test-concurrency 1 "tests/relay/*.test.ts"` for the operator, publisher, room, admission and TLS tests. With Chrome installed, `node --import tsx --test tests/relay/browser.ts` checks an old tab first, then runs two separate browser contexts through a complete synthetic round, including interrupted input, recovery, results, return and revocation. These tests listen only on 127.0.0.1, generate fresh keys in memory and scope trust to the test clients. They do not measure Internet quality or change the machine's certificate store.

The [wire definitions](wire.ts) and [publisher](publisher.ts) sit outside the game SDK. Arena uses the same binary input and snapshot messages over direct and paired sockets. The publisher's heartbeat crosses both hops, so Arena receives a round-trip measurement that includes the browser.
