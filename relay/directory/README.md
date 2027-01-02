# Local server directory

The directory lists servers whose hosts opt in. Starting a party or sharing an invitation publishes nothing.
This service runs separately from the invitation relay. It has no join route, game files, or simulation.

## Local API

[`listenDirectory({ catalog, approve })`](service.ts) takes the trusted catalog for one release.
It listens on an unused HTTP port on `127.0.0.1` and returns `{ origin, open, reserve, close }`.
Await `close()` to discard the listings and end open connections.

The caller supplies `approve(bearer)`. It returns `undefined` for an unknown credential and the same
`AbortSignal` for every request from one approved host. Give each host a separate signal.
Abort the signal to revoke approval and remove its listing from subsequent results.
The directory neither issues credentials nor connects to an account service.
Use only synthetic approvals on this plain HTTP listener. The service does not enable cross-origin browser reads.

[`listServers(origin, catalog, { gameId, modeId? }, signal?)`](../../web/network/directory.ts)
returns `{ ok: true, servers }` for a successful query, including an empty array for no matches.
On failure, `{ ok: false, reason }` distinguishes `unreachable`, `incompatible`, `invalid`, `busy`, and `cancelled`.
The viewer checks the full catalog revision before accepting any rows, even an empty list.

## Read from the lobby

Pass `{ origin, catalog }` as the third argument to [`serveSite`](../../server/assets.ts).
Use the directory’s exact `http://127.0.0.1:<port>` origin with a nonzero port other than 80.
Bind the lobby to `127.0.0.1` on a separate port. Without this option the lobby has no directory route.
Keep this option off behind a TCP forwarder, including desktop LAN sharing. Forwarded connections
can look local to the lobby. Use a separate, unshared listener for local requests.

Call `listServers(location.origin, catalog, filter, signal)` from the lobby. A browser can send
loopback cookies across ports. The lobby ignores cookies, rejects authorization headers and
builds a fresh request from the game and optional mode. This request goes directly to the
loopback service, even with an HTTP proxy configured. It forwards no browser headers or redirects.
The lobby and game keep their usual content security policies.

The route accepts `GET /servers?gameId=example` with an optional `&modeId=pairs` filter.
It returns a checked list, `409` for a release mismatch, `429` for a busy reader or directory
and `502` for other upstream failures. Each lobby handler allows four simultaneous queries
and eight queries per second with a burst of 32. Closing a pending read cancels the upstream request.

## Trusted operator

After authenticating a host, call `open(owner, publication)` in the directory process.
Pass the approval's `AbortSignal` as `owner`. Use the same [publication](../../shared/directory.ts) as for HTTP.
The call returns a `DirectoryLease` synchronously or `undefined` on refusal.
HTTP and operator listings share the directory, its request budget, and one slot per approval.
Each can update or withdraw only listings it created.

Use `reserve(owner, publication)` when the operator needs a listing ID before it can advertise the server.
A reservation uses the same approval, capacity, validation, request budget, and 30-second deadline as `open`.
It stays out of queries until the first successful `renew(publication)` publishes the supplied snapshot under the reserved ID.
Finish any required checks before renewing. Close the lease if a check fails.

- `id` identifies this listing for its lifetime.
- `current()` returns a copy of the public row or `undefined` before publication or after the lease ends.
- `renew(publication)` replaces the row and restarts the 30-second lease. Failure returns `false` and leaves the deadline unchanged.
- `close()` withdraws this listing. Repeated calls leave later listings alone.
- `signal` aborts on withdrawal, expiry, owner revocation, or service shutdown, even without requests.

The directory frees the slot before notifying abort listeners. A new lease always gets a new ID.

## Publish from a separate player lobby

This opt-in service link shares discovery across local processes. The player runs the room, checks
access and hosts each round. The directory receives only a release revision and public listing
details. The link carries no game files, player identities, visit approvals or game messages.
It supplies no cross-lobby join route. Leave the normal lobby and LAN settings unchanged.

1. In the directory process, use `listenDirectory({ catalog, approve, publishers: true })`.
   Keep the listener on loopback and away from port forwarders. Give each trusted host a different
   temporary approval. Use synthetic credentials only. A second host can share the same directory.
2. In each player process, [create a publisher](publisher.ts) with
   `publisherDirectory({ catalog, origin, credential })`. Configure the exact loopback origin
   returned by the directory. The trusted function `credential(owner)` returns the bearer for
   that local approval signal, or `undefined` to refuse. Keep the bearer out of browser state and URLs.
3. Use the resulting directory with [createHosting](../hosting/README.md#publish). The host can
   withdraw by closing its handle. Abort its approval to cancel a pending publication.
4. In a separate lobby, use the [read route](#read-from-the-lobby) with the same catalog and
   directory origin. Always check admission at the player host. Discovering a row grants no access.

### Connection lifetime

The host opens one WebSocket to `/publication` with one `Authorization: Bearer` header.
The directory rejects browser origins and cookies. Each text frame has a 1 KiB limit.
Up to 16 connections can publish, within the listener's 32 connections and the shared listing budget.
Each link allows two updates per second with an initial burst of eight.

| Host sends | Directory replies | Effect |
| --- | --- | --- |
| First complete [publication](../../shared/directory.ts) | `{ id, revision }` as JSON | Reserve one hidden ID for this approval |
| Next complete publication | `ok` | Make the row visible or replace it and restart its 30-second lease |
| Update while the request budget is busy | `busy` | Keep the previous state and deadline |

The host waits for a reply before sending again. It retries a busy update after a second with
fresh room details. A missing reply ends the connection after eight
seconds at most. A closed connection, revoked approval or expired lease ends the listing and the
dedicated room. A search already in flight can still return an old row. After an interruption,
start a fresh publication and search again. Previous IDs and visit approvals cannot be reused.

## HTTP contract

| Request | Result |
| --- | --- |
| `GET /servers?gameId=example` | `200` with `{ revision, servers }` in registration order, across all modes |
| `GET /servers?gameId=example&modeId=pairs` | Only servers running that alternative mode |
| `POST /servers` | `201` with a new listing, one per approval |
| `PUT /servers/{id}` | `200` with the replacement listing, keeping its ID and renewing its lease |
| `DELETE /servers/{id}` | `204` after withdrawal |

Reads require no credentials. Each write requires one `Authorization: Bearer` header with a 43-character base64url value.
POST and PUT require a length-delimited `application/json` [publication](../../shared/directory.ts)
with `public: true`, the full catalog `revision`, and a complete `server` object.
Only a successful publication or replacement keeps a listing visible for the next 30 seconds.
Refresh before expiry, even when nothing changes. Expired and withdrawn IDs cannot be renewed.

The host selects `gameId`, `version`, `mapId`, and optionally `modeId` from the catalog.
Omit `modeId` for the map default. The game version alone cannot establish release compatibility.
The directory supplies a random public `id` and a display `name` derived from it.
Neither grants access. The viewer owns ping. The directory accepts no free text or additional fields.

| Host report | Meaning |
| --- | --- |
| `places` | Player capacity within the map's minimum and maximum |
| `players` | Occupied player places, from zero to capacity |
| `space` | People who can still come in, from zero to 63. Zero also means full when `places` are open |
| `spectators` | Separate count from zero to 64. Together with `players` and `space` at most 64 |
| `password`, `accountsOnly` | Boolean access requirements |

The directory checks ranges. It cannot verify attendance or enforce admission rules.
Invalid requests return an empty error response. Missing approval returns `403`.
A stale or foreign listing ID returns `404`. A duplicate publication or release mismatch returns `409`.

The service allows 64 listings, 32 connections, and 20 requests per second with a burst of 100.
Capacity and request limits return `429`. Write bodies have a 1 KiB limit. The viewer caps replies at 32 KiB.

## Loopback checks

From the repository root, run `node --import tsx --test "tests/directory/*.test.ts"`.
The [tests](../../tests/directory/directory.test.ts) exercise the synthetic Example and Other games,
including map defaults, the Pairs alternative, a release mismatch, revocation, and shutdown.
Run `node --import tsx --test tests/hosting/shared-directory.test.ts` for the
[separate process checks](../../tests/hosting/shared-directory.test.ts). Two player hosts use
Example, a separate directory and an independent lobby reader. The tests cover local password
admission, rotation, withdrawal, process loss and fresh publication after restart.
