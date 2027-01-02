# Hosting a public rotation locally

The [operator](service.ts) connects a [player-hosted room](../../server/room/public.ts),
[server directory](../directory/README.md) and [admission](../admission/README.md) in one trusted process.
This integration opens no additional listener. The player runs the game and serves its files.
The operator never dials an address from a listing or uses a private invitation to admit a visitor.

## Try a rotation on one computer

Use a trusted checkout and a local build in `dist`. [Check the game package](../../sdk/README.md)
and review its host code before building. Run `node --import tsx scripts/try-community.mjs`
from the repository root in an interactive terminal. The [launcher](../../scripts/community.ts)
checks the release against the checkout and serves a private copy. Normal launches stay unchanged.

1. Open the printed address with a test profile. Create the first party, stay alone and add
   maps to the queue. Choose a public test name before you list the rotation.
2. Paste the invitation link from this lobby into the terminal, or type the eight characters
   after `#join=`. If the format is wrong, the terminal asks again. A valid code for the wrong
   party ends the trial. Check the first map and capacity, then set a temporary test password.
   Both inputs stay hidden. To allow guests without a password, start with `--open` and
   confirm with `OPEN` when prompted.
3. Use a separate browser profile on this computer to open the same address. Choose **Servers**
   for that game. Guests use the listing and any server password. Keep the party code private.
4. Start the first round as the owner. Later rounds follow the queue. Leaving as owner closes
   the listing. Other private parties can keep playing. Press Ctrl+C to stop the whole trial
   and remove its working copy.

The terminal can approve only the original local creator of the first party. A new owner or
changed queue needs a new trial. Both listeners use `127.0.0.1` on temporary ports. Keep the
address on this computer and never forward either port. Neither mode above runs an account service.
A block ends a guest's visit, but they can use a new guest identity.

Run `node --import tsx tests/hosting/launcher-browser.ts chrome`. The [test browser](../../README.md#develop-and-test)
is the Chromium headless shell on Windows and defaults to installed Chrome elsewhere.
Use `firefox` or `webkit` in place of `chrome` to check another browser. This test builds the
Signal fixture in a temporary directory. It uses two browser profiles and a separate approval tab
to check the invitation, password, launch, automatic map change and return to the original party.

## Try an account-only rotation

Run `node --import tsx scripts/try-community.mjs --accounts` in a private interactive terminal
instead of either mode above. Use the same checked build. Anyone who can read the terminal can
read the trial codes. Do not share or record it. The launcher accepts no other flag with this one.

1. Open the printed address. You can try **Settings → Account** before creating a party.
   Use a made-up address ending in `@example.test`. The terminal prints eight digits without the
   address. Make one request at a time. The trial sends no mail and verifies no real identity.
2. To copy settings, turn on **Sync settings on this device** and choose which differences to keep.
   Open the same lobby in another browser profile and sign in again to check the result.
   Sign-in alone copies nothing. Each window makes its own sync choice.
3. To list a server, create the first party and enter its private code in the terminal as above.
   Check the rotation and type `LIST`. Visitors must sign in. There is no server password in this mode.
4. In another profile choose **Servers**, join the server and choose **Sign in**.
   Approve only a visit you requested yourself. The separate tab asks for its own code even
   if you signed in to Settings. Both use the same [delivery limits](../accounts/README.md#limits).
   Wait a minute between requests for one address. After three codes in 15 minutes, wait 15 minutes
   before opening a fresh link. Codes for Settings and other windows count too.
5. Press Ctrl+C to stop the trial. It forgets accounts, synced settings and all sessions.
   A browser keeps the local settings you chose. Clear the terminal history of displayed output
   before sharing your screen.

Run `node --import tsx tests/hosting/launcher-browser.ts chrome --accounts` for the two-profile
check. It waits out the real delivery limit and confirms that the visitor can still read settings
after a visit with the same account. Erasing the account copy leaves the applied theme in the second profile.

## Connect a local lobby

The optional [community service](operator.ts) combines these interfaces for local testing.
The normal lobby can still run by itself. Use a single trusted installation and synthetic credentials.

1. Call `await listenCommunity({ catalog, accounts })` in the trusted process. Omit `accounts`
   to allow guest and password checks only. The service opens its own loopback port for listings and
   the [access page](../access/README.md). It accepts no HTTP publication credentials.
2. Pass the returned `community` to both `await serveSite(root, names, community)` and
   `attachRooms(server, catalog, source, names, community)`. Bind the lobby to `127.0.0.1`
   on a separate port. Use the same release throughout. Every party member needs an original connection
   or a resume from this lobby origin. Wildcard and LAN listeners cannot start or proxy visits.
   Keep this listener separate from raw port forwarders, including the desktop LAN forwarder.
   A forwarded connection can look local to the lobby.
3. Use `community.publish(owner, offer, access)` as described below. Keep the owner approval signal
   and local owner key in the trusted host. The site gives its own browser the configured operator
   origin on `/catalog.json`. A directory without visitor support leaves the Servers page hidden.
   Listings cannot direct the browser to a different operator.
4. The lobby handles [visitor connections](../../docs/networking.md#open-a-visitor-connection)
   and reads the directory on behalf of the browser. The socket goes directly to the in-process
   operator without forwarding the HTTP request. Cookies can span local ports. The access page
   ignores them and accepts only its own origin for submissions.
5. On shutdown call `await community.close()` before closing the lobby and the optional account
   service. The operator ends proposals and publications, closes pending routes and releases grants.

The operator limits each lobby to 256 visitor sockets with 24 upgrades per second and an initial
burst of 128. Up to 128 sockets across lobbies can wait for admission. All lobbies share one
loopback source with a separate limit of 128 visitor sessions, including held approvals.
For protected solo visits the lobby reports the socket's reason for closure. A changed server
needs a fresh selection. When a place disappears or the host reconnects after sign-in, the
[approval tab](../access/README.md) can retry the same permit for up to 30 seconds. The
operator checks the current server and capacity on each try and discards the permit on cancellation.

Each access page calls `settled(approved)` once. The page revokes abandoned sessions. After approval, the operator
revokes the account session when the visit ends or a pending party approval is withdrawn.
The [operator tests](../../tests/hosting/operator.test.ts) exercise these paths with the Example game.

Run `node --import tsx tests/hosting/browser.ts chrome`. On Windows, install the
[Chromium headless shell](../../README.md#develop-and-test) first. Other systems use Chrome
by default. Use `firefox` or `webkit` with the matching Playwright browser.
The [browser exercise](../../tests/hosting/browser.ts)
uses independent contexts, a synthetic game and an in-memory inbox. It drops one connection in
the lobby, then disconnects a spectator and a player during a match. It checks which game packets
each receives and starts a private round after the group returns from the public rotation.
It needs no running lobby or email account.

Run `node --import tsx tests/hosting/app-browser.ts chrome` to try a protected group visit through
the [bundled lobby](../../tests/hosting/app-browser.ts). Two friends use an invitation and the
Servers page. Each approves in a separate tab. When one changes from Play to Watch, they need
fresh approval before the leader can confirm. Both return to the original private party.
The same browser choices apply. This check stays in the lobby throughout.

## Publish

1. Create one `createHosting({ catalog, directory, resolve? })` per operator. Supply a directory
   for this release. Use the local directory or a [separate discovery service](../directory/README.md#publish-from-a-separate-player-lobby).
   Only the local community trial wires up the visitor connections. For verified visits, pass the [account service](../accounts/README.md)'s
   synchronous session resolver. Keep it local and free of side effects.
2. Authenticate the owner. Pass their stable approval signal, a dedicated room's `publicOffer`
   and `{ accountsOnly, password? }` to `await hosting.publish(owner, offer, access)`.
   Refusal returns `undefined`. A private reservation keeps the server out of queries during setup.
   A changed selection or withdrawn approval cancels publication. With a separate directory, the host
   dedicates the room before the first confirmation. Cancellation or link loss after that point closes
   the room even while `publish` is pending.
3. On success, `host.id` names the listing. The operator renews the 30-second lease every ten seconds
   and whenever a rotation changes the game, map or mode. A repeated map with the same rules needs no extra write.
   Use `host.refresh()` to request an early update of the counts. It returns the latest confirmed
   row, which can still show the previous counts while a remote update is pending. If the directory is busy, all updates
   wait at least a second. The next sweep retries with the current room until the lease expires.
   A read can still show the previous listing during that delay. An old selection cannot admit a visitor.
4. `host.close()`, owner departure, approval revocation, directory disconnection or lease expiry
   ends the dedicated room and aborts `host.signal`. Visitors leave that server. Independent
   private parties keep running. To change access or recover after a loss, host a new rotation.

## Visit

Call `hosting.inspect(selectedRow)` before proposing a server. It checks the current room
against the selection. Counts may change. The map, mode, version, capacity and access must still match.
Everyone joining needs one unit of `space`, including each spectator. Those who want to play also
need a place in `places - players`. A returning visitor resumes an existing membership. Always
check the room again at admission, even if the directory just returned a listing.
For a solo visitor, pass `'play'` or `'watch'` as the second argument to `hosting.inspect`.
It checks the owner's connection and those limits before asking the visitor to sign in.
Do not pass a listing from another release. Validate the revision when reading the directory.

Each member needs an authenticated operator session and a separate fresh WebSocket to the public room.
The transport supplies the source key, owns the session signal and authenticates each new pipe.
It must bound payloads, disable compression and handle errors and discarded sockets before admission.
Never accept a socket, alias, account ID or claimed approval from a party message.

1. `hosting.visitor(source, sessionSignal, accountToken?)` returns a visitor or refuses.
   Omit the token for a guest. Send passwords and account tokens only to the trusted operator.
2. `await visitor.approve(selectedRow, { socket, name, spectator? }, password?)` returns an
   opaque single-use permit or refuses. Keep it in memory. The approved pipe, public name
   and play or watch choice belong to that permit. The party never receives it.
3. `hosting.join(selectedRow, permits)` checks the whole group synchronously.
   A refusal names the reason (`gone`, `changed`, `full`, `reconnecting` or `refused`).
   A full room or duplicate account leaves other approvals usable until they expire.
   Success returns one `visit` per participant in the same order. Their pipes receive room
   sessions directly. The original party connections stay open.
4. Abort the operator session at sign-out or loss of that session. To recover only the room pipe,
   authenticate the same visitor, call `visit.resume(newSocket)` and send the rotating room token.
   A session abort removes the visitor immediately. Account validity is checked at approval,
   admission, recovery and once a second during the visit. `hosting.check()` runs that sweep now.
5. Call `visit.leave()` to return. Watch `visit.signal` for removal or shutdown.
   Guests can obtain new guest identities. Require accounts to keep a block across new sessions.

Close the operator with `hosting.close()`, then close the directory and account service separately.
[Loopback tests](../../tests/hosting/hosting.test.ts) exercise this with the Example game,
real WebSockets, a private party, a local directory and synthetic email delivery.

## Bring a party

Create one [group service](groups.ts) with `createGroups(catalog, hosting)` for the operator.
Pass `groups.start` as the fifth argument of `attachRooms` on the private lobby.
Bind the lobby to `127.0.0.1`. Every member must connect or resume from that exact lobby
origin, just as when the full operator handles the visit.
The leader chooses a [listing](../directory/README.md). Each visitor sends an individual answer
over their private room connection. See the [party messages](../../docs/networking.md#visit-a-public-server-with-friends).

The operator accepts a ticket once. Call `groups.claim(ticket, id, { server, name, choice }, joined)`
with the same selection, public name and role. Check the returned entry's signal and close the
pending socket if it aborts. Call `entry.approve(visitor, socket, password?)` to hold access for
the proposal. A change of choice releases the previous grant. Call `entry.disconnect()` on loss
before admission. The operator must keep credentials, tickets and socket handles private.

The leader confirms the whole group. The synchronous `joined(guest)` callback binds each public
session. It must not throw, enter the room again or run third-party code. Call `guest.resume`
on recovery and watch `guest.signal` for the end of the visit. The operator's admission check is
authoritative even when the party displays an earlier approval. When the server fills up or its
host is reconnecting, the group can retry with the same approvals until the proposal expires.
Invalid credentials or a change of destination end the proposal on confirmation.

At most 128 groups can be active. Each party can propose once per second with a burst of eight.
All parties share a budget of eight per second with a burst of 64. On shutdown call `groups.close()`
before `hosting.close()` to cancel any pending tickets.
