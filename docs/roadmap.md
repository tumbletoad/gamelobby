# Playtest sequence

## 1. Friends can finish a round

Get a group from one link to a shared result. Use Arena to expose network problems. Test the game from the guest seat. Check that the host and guest agree on damage, cover, pickups, deaths, and score. Play again in the same room.

GameLobby owns the invitation, teams, settings and results in its own window or a browser. Try each map’s own rules first, then play the same ground as a free-for-all and in teams. Check that the party can carry a favourite mode and teammates into a different game or draw new teams for a rematch. Switch modes without a new download. When changing maps, fetch only missing files. Keep each player’s controls independent.

The host runs a simulation worker for each match. Clients exchange inputs and snapshots over a WebSocket. A background browser tab should never slow the match for the rest of the party. Delayed packets can still hold up later ones. Compare other transports with real game traffic, including jitter, bursts of loss, connectivity and hosting costs. Keep transport selection outside game code.

Verify LAN and [optional internet invitations](../relay/README.md) separately. The desktop runs the match on both paths. A private operator can provide a single release and forward traffic. Keep sharing explicit and allow the host to revoke it during a round.

Test mixed connections, slow laptops and a host leaving. Aim for under thirty seconds from opening the link to playing, excluding time spent waiting for people. Count failed launches too. A successful test on one PC cannot establish this.

## 2. A friend brings a game

Use the [SDK contract](../sdk/README.md) and [local launcher](integration.md#try-your-game-in-a-private-party). An invited creator should be able to check the game, try it from several seats and change games without losing the party. Then test a reviewed build with friends on separate devices. Give authors a way to inspect their own game messages and reproduce disconnects. Allow breaking protocol changes while the games can move together.

[Command](https://github.com/tumbletoad/gamelobby-command) and [Circuit](https://github.com/tumbletoad/gamelobby-circuit) are early design sketches. A strategy prototype could test command ordering and replay. A racing prototype could test steering prediction and close finishes. Pick the network tests to suit each game once its rules take shape.

A game declares which networking patterns it supports. Document the requirements and limits of real-time host snapshots, ordered commands and independent server authority so a developer or coding assistant can choose. Keep the party and result format common. Extend game statistics by game ID and schema version.

## 3. Open the catalog

Invite external developers when independent games can integrate from documentation, the SDK has compatibility tests and we can revoke a bad build. Keep the protocol and reference implementation open. Test community submissions in isolation before enabling them on the hosted service.

Separate permission to run from editorial selection. All eligible releases can be found through search. Default recommendations require review of the specific build, reliable launches and finishes, and evidence that groups come back. Give small releases a route through human playtests. Never sell a place in the default view.

Filter by genre, team arrangements, exact party size, observed duration, platform, input and measured device compatibility. Add open parties and solo matchmaking when blocking, reporting and moderation are ready. Keep guest invites available.

## Hosting and creator pay

Joining remains free. Keep the first games free to host. A later creator could offer paid hosting on the managed service through a one-time purchase or a subscription. Check that entitlement when someone opens a match. Keep the purchaser separate from whichever device runs the simulation. Losing the simulation host should never present a guest with a bill.

A proposed experiment would split a small hosting purchase equally with the creator. A separate pool could share subscription income according to how many distinct subscribers actually host a creator's games. Decide how to handle fees, taxes, refunds, repeated sessions and abuse before setting rates. No percentage or price is a commitment.

An open-source game can run on independent installations under its own license. A hosted service sells convenience and access to that service. Keep credentials, customer records and financial operations outside game packages. Decide whether billing needs its own private service when it exists.
