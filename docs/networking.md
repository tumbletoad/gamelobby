# Choose what travels between players

When two people strike a bell at the same instant, the game has to pick one winner. When a player turns to look behind them, waiting for another computer would make the controls feel slow. Decide what needs a ruling and what you can show immediately.

The game uses [GameSession](../sdk/index.ts) in the browser and [Authority](../sdk/authority.ts) on the host. GameLobby handles invitations, player identity within a match, downloads, the connection and the results screen. Your game chooses the bytes, simulation and presentation. These examples share one transport. There is no network mode to set in the manifest.

## Two working examples

### Bell Garden · send a choice and the whole board

1. The host shows bell 4 on turn 12. Both players send a turn number and a bell.
2. The host accepts the first eligible correct strike for turn 12. It awards one point, chooses another bell and advances to turn 13.
3. The second strike arrives with turn 12. The host ignores it. The slower player neither scores nor takes a penalty for missing.
4. The host sends the new board. It repeats the board once a second during the round and sends an immediate copy to a returning player.

See the [strike format](../examples/bell-garden/src/protocol.ts) and [host rules](../examples/bell-garden/src/authority.ts). This works because the board is small and a successful strike ends the turn. It favours the first message to arrive. A lost strike may need another press.

If a move spends something, give the request an ID that stays the same on retry. Suppose a builder orders a turret and loses the reply. The host should remember the decision for that seat and request, return it on retry and charge the builder once. One simple rule is to allow one purchase at a time per seat, in strict sequence. Keep the last accepted or rejected number and the reply. Repeat that reply for the same number, refuse older numbers and accept only the next number for a new decision. Retain the record across reconnects and discard it when the match ends.

### Arena · predict movement and reconcile it with the host

Arena runs 120 simulation steps a second. A player can turn the camera immediately. The client predicts its own movement and sends controls in batches, up to 60 packets a second. It repeats recent commands so a missed send need not lose a jump. The host applies a command once and rules on collisions, pickups, hits and scores.

When a snapshot comes back, the client can start from the confirmed position, replay unacknowledged controls and ease small visual corrections. Other players can be drawn from a short history of snapshots. It is easy to correct a position by a few centimetres. It is harder to take back a death. Prefer to wait for a ruling when the decision depends on information the player does not have.

Read [Arena's network design](https://github.com/tumbletoad/gamelobby-arena/blob/playtest/second-edition/docs/netcode.md) for its limits on forecasting, rewind and input gaps. [Snapshot interpolation](https://gafferongames.com/post/snapshot_interpolation/) explains the trade between a steady picture and delay.

## Other games to try

| Game | First approach to test | Failure to rehearse |
| --- | --- | --- |
| Strategy with hundreds of units | Schedule accepted orders for a future simulation step. Send checkpoints so a player can catch up. | Run the same battle on two machines. Compare the simulated world at each checkpoint, including random choices and the order of tied events. |
| Racing | Predict local steering, then correct from the host. Let the host decide contact, pickups and finish order. | Two cars collect the same item on a bend. One player reconnects before the next checkpoint. |
| Hidden information | Give each player a private view with `output.send(bytes, playerId)`. | A player returns after a card exchange. Restore only what that player should see. |

These are design options for future games. Strict [deterministic lockstep](https://gafferongames.com/post/deterministic_lockstep/) also requires every peer to agree on every simulation step. The [Age of Empires networking retrospective](https://www.gamedeveloper.com/programming/1500-archers-on-a-28-8-network-programming-in-age-of-empires-and-beyond) describes the cost of waiting for commands. Check whether a slow or disconnected player can stall everyone else before adopting it.

## What survives a gap

The host computer runs one trusted simulation worker per active match. Changing the party leader changes who can press Launch and End match. Closing the host service ends the connection for everyone. The optional [internet relay](../relay/README.md) forwards play to the same host. If the publishing desktop permanently leaves the party, its internet guests leave with it before any handoff. The owner of the host computer can alter the simulation. Treat scores as results among friends. Review all host code before running it.

| Phase | GameLobby | Your game |
| --- | --- | --- |
| Party | The leader picks a game, map and shared settings. Each player controls their own settings and team. | Describe the choices in the manifest. No network traffic from the game yet. |
| Loading | Freeze the roster and settings in a new match. Every client must verify the core and the chosen map. The host waits for every seat to be connected and ready. | Report measurable preparation with `session.progress` if useful. Call `session.ready()` when play can start. |
| Playing | Start the worker and keep the original scoring roster even if a player leaves. No late joins. | Send the first board from tick 1. Output during construction is ignored. Trust only the seat identity supplied to `input` and validate every player command. Decide what an unattended player does and how to restore a returning player. |
| Back in the party | Show a valid result or explain an interruption. Keep the remaining players together. | Finish once. Release resources in `dispose`. Leave the next map to GameLobby. |

While loading, fresh progress from any seat or a new ready seat renews a two-minute idle timer. There is also a ten-minute deadline for the whole launch. A game reporting 100% still has to call `ready()`. A player leaving during loading cancels the launch.

After a connection loss, keep the page open. The page retries for up to 15 seconds from its own detection. The host holds the seat for 15 seconds from its detection. Both windows must still be open. A refresh discards the seat credentials. In play, a permanent departure ends the match if too few players remain. Otherwise the game must be able to continue without fresh input from that seat.

## Delivery and limits

The [integration guide](integration.md#write-the-host-simulation) describes the SDK calls. The following limits apply to the current build.

| Direction | Payload | When under pressure |
| --- | --- | --- |
| Browser to host | 1–16,384 bytes. Sustain up to 90 sends per second with bursts of 30 at the browser. | The browser can skip a send if more than 16 KiB is already queued. |
| Host to browser | 1–65,536 bytes per snapshot. | The host can skip a snapshot for a peer above 32 KiB queued. Above 512 KiB it can close that connection. |
| Host to scoreboard | Absolute scores by player and team ID. | Live updates are sampled at most twice a second. Include the complete final scores in `finish`. |

Even an empty socket queue can hide a busy simulation. The [worker queues](../server/room/port.ts) can skip new data when 64 inputs or eight private snapshots for a seat are pending. Broadcasts share a separate queue of eight snapshots.

[WebSocket](https://www.rfc-editor.org/rfc/rfc6455) orders messages on a live connection. A [send queue](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/bufferedAmount) says nothing about whether the other game has applied a command. Include a way to recognise duplicates, acknowledge progress and recover from missing messages. For a held control, specify when to release it if the next message never arrives.

### For lobby maintainers

The [room protocol](../shared/protocol.ts) is internal to GameLobby. Games receive only their own payload. The transport prefixes each binary message with the 16 bytes of the match UUID. The receiver checks the size and current match before passing it on.

A full party notice sets a new `base` during loading or play. Roster, connection and phase changes trigger a full notice. Returning to the party clears the base. Compact notices replace whole columns for that base. Never add their values to the previous columns.

- `loading` sends progress and ping by current party order, plus a list of ready player indices in readiness order.
- `live` sends ping by current party order, scores by frozen player order followed by computer players, and team scores by map team order. A missing value is `null`. Zero is a score.

The [sender](../server/room/party.ts) and [reader](../web/network/validate.ts) must agree on those orders. Test a teammate leaving, a guest reconnecting just as the last seat becomes ready, and a switch to a map with different teams and statistics. See [playtesting](playtesting.md) for real party tests.
