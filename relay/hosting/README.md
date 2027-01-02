# Hosting a public rotation locally

The [operator](service.ts) connects a [player-hosted room](../../server/room/public.ts),
[server directory](../directory/README.md) and [admission](../admission/README.md) in one trusted process.
This integration opens no additional listener. The player runs the game and serves its files.
The operator never dials an address from a listing or uses a private invitation to admit a visitor.

## Publish

1. Create one `createHosting({ catalog, directory, resolve? })` per operator. Supply a directory
   for this release. For verified visits, pass the [account service](../accounts/README.md)'s
   synchronous session resolver. Keep it local and free of side effects.
2. Authenticate the owner. Pass their stable approval signal, a dedicated room's `publicOffer`
   and `{ accountsOnly, password? }` to `await hosting.publish(owner, offer, access)`.
   Refusal returns `undefined`. A private reservation keeps the server out of queries during setup.
   A changed selection or withdrawn approval cancels publication.
3. On success, `host.id` names the listing. Every ten seconds the operator renews its 30-second
   lease from the room. When the directory is busy it retries on the first sweep after a second,
   usually within one to two seconds, until expiry.
   Use `host.refresh()` to request an immediate update. A read may still show the last published counts.
4. `host.close()`, owner departure, approval revocation or lease expiry ends the dedicated room
   and aborts `host.signal`. To change access, host a new rotation.

## Visit

Call `hosting.inspect(selectedRow)` before proposing a server. It checks the current room
against the selection. Counts may change. The map, mode, version, capacity and access must still match.
Everyone joining needs one unit of `space`, including each spectator. Those who want to play also
need a place in `places - players`. A returning visitor resumes an existing membership. Always
check the room again at admission, even if the directory just returned a listing.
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
authoritative even when the party displays an earlier approval. Losing capacity lets the group
retry. Invalid credentials or a change of destination end the proposal on confirmation.

At most 128 groups can be active. Each party can propose once per second with a burst of eight.
All parties share a budget of eight per second with a burst of 64. On shutdown call `groups.close()`
before `hosting.close()` to cancel any pending tickets.
