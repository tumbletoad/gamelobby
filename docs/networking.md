# Choose what travels between players

Decide which actions need a ruling from the host and which the player can see immediately. A camera turn should feel instant. Two people reaching the same weapon need one decision about who gets it.

The game uses [GameSession](../sdk/index.ts) in the browser and [Authority](../sdk/authority.ts) on the host. GameLobby handles invitations, player identity within a match, downloads, the connection and the results screen. Your game chooses the bytes, simulation and presentation. The same connection supports different approaches within a game. Choose one for each action.

## Pick a strategy for each action

### Resolve contested actions once

Include the object ID and the version that the player saw in the request. If two people reach the same weapon, the host checks the pickup is available and the player is in range. After a successful pickup, invalidate that version. A late request for the old version cannot claim a later respawn. Send the outcome to both players.

If a move spends something, give the request an ID that stays the same on retry. Suppose a builder orders a turret and loses the reply. The host should remember the decision for that seat and request, return it on retry and charge the builder once. One simple rule is to allow one purchase at a time per seat, in strict sequence. Keep the last accepted or rejected number and the reply. Repeat that reply for the same number, refuse older numbers and accept only the next number for a new decision. Retain the record across reconnects and discard it when the match ends.

### Arena · predict movement and reconcile it with the host

Arena runs 120 simulation steps a second. A player can turn the camera immediately. The client predicts its own movement and sends controls in batches, up to 60 packets a second. It repeats recent commands so a missed send need not lose a jump. The host applies a command once and rules on collisions, pickups, hits and scores.

When a snapshot comes back, the client can start from the confirmed position, replay unacknowledged controls and ease small visual corrections. Other players can be drawn from a short history of snapshots. It is easy to correct a position by a few centimetres. It is harder to take back a death. Prefer to wait for a ruling when the decision depends on information the player does not have.

Read [Arena's network design](https://github.com/tumbletoad/gamelobby-arena/blob/main/docs/netcode.md) for its limits on forecasting, rewind and input gaps. [Snapshot interpolation](https://gafferongames.com/post/snapshot_interpolation/) explains the trade between a steady picture and delay.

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
| Party | Friends can gather before choosing a game. The leader picks the game, map and rules. Members can take a seat or sit out. The leader can also move them. | Describe the choices in the manifest. No network traffic from the game yet. |
| Loading | Freeze the active mode, roster and settings in a new match. Each seated player verifies the core and the chosen map. The host waits for every seat to be connected and ready. | Report measurable preparation with `session.progress` if useful. Call `session.ready()` when play can start. |
| Playing | Start the worker and keep the original scoring roster even if a player leaves. No new playing seats. | Send the first board from tick 1. Output during construction is ignored. Trust only the seat identity supplied to `input` and validate every player command. Decide what an unattended player does and how to restore a returning player. |
| Back in the party | Show a valid result or explain an interruption. Keep the remaining players together. | Finish once. Release resources in `dispose`. Leave the next map to GameLobby. |

Party membership is separate from the game's roster. If eight friends choose a six-player map, six can play while the other two stay in the party. Waiting members receive score updates through the lobby protocol. The party screen shows the result when the match ends. They receive no game packets and cannot issue game commands. The party leader can sit out and still launch or end a match. In that case the first seated player becomes the game's `match.hostId`. This gives them no control over the party.

A new guest who tries to play through a private invitation during a round receives `in-progress`. GameLobby tries again while the invitation stays open and valid. This guest has no seat yet and receives no game traffic. Players who reconnect in time keep their original seats. Some games also let new guests [watch the round](#watch-without-taking-a-seat).

The host tracks [loading progress](#loading-a-match) separately for each seated player. A game reporting 100% still has to call `ready()`. A seated player leaving during loading cancels the launch. A waiting member can leave without interrupting play.

If the connection drops, **keep the page open**. Refreshing discards your seat credentials. The [page](../web/network.ts) has 15 seconds from detecting the loss to start another attempt. The [host](../server/room/party.ts) holds a disconnected seat for 15 seconds from its own detection. These clocks can start at different times. A reply already in flight can arrive after the page’s deadline and still count if it beats the next one-second connection check.

During play, a permanent departure ends the match if too few players remain. Otherwise the game must be able to continue without fresh input from that seat.

### When a player stops sending input

A live connection tells you the lobby is reachable. Someone can lose their game frame, stay in the party and receive the result without sending another command. The simulation can go the rest of the round without a `disconnect` for that seat.

Make progress depend on the simulation clock. Release held actions after a bounded gap. In a turn-based game, skip a missed turn when its time runs out. In a race, set a finish deadline even if nobody crosses the line. End the match once everyone finishes or the deadline passes. Mark unfinished players in the game and leave their finish times out of the results. A reconnect should restore the current state without replaying an action already applied.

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

Send `{ "type": "create", "name": "Pilot" }` to start without a game. A party can hold 64 members. The room omits both game and map IDs until someone adds a map. Check `selectedRoom(room)` before reading the game's rules. `room.players` includes the whole party. `room.seats` lists member IDs in play order, capped by the active map. In compressed `columns` messages the seat list uses indices into the party roster and ping follows roster order.

Send `{ "type": "seat", "seated": true }` to play or set `seated` to `false` to sit out. The host can include a `playerId` to move someone else. A seat request can include a team unless the host chose shuffle. The same `playerId` in `team` changes the side of someone who already has a place. A smaller map keeps the first seats in order. When space opens on a later map, or the same map has space after a round, the service seats connected waiting members, and the one who has waited longest comes first. `room.sittingOut` lists the members who chose to sit out, including spectators. They stay out on every map until they take a seat. On a full map or during a round, somebody without a seat can send `false` to stay out, or `true` with `"wait": true` to wait for space again. Without `wait` the service refuses, so a lost race for the last seat changes nothing. Waiting members are in neither list. The [room tests](../tests/rooms/party.test.ts) cover the choice across a full map, a lost connection and a larger map. The [browser exercise](../tests/network/browser.ts) tests the two roles with a small scoring game.

Only the host can send `remove` with another member's `playerId`. In a private party this ends that membership, including its reconnect tokens and any [one-use relay slot](../tests/relay/scope.test.ts). A valid party code or a new invitation can still admit the person as a new member. Removing a seated player stops a launch in progress. A running round continues if the map still has enough players. [Room tests](../tests/rooms/rooms.test.ts) exercise both outcomes with the Example game.

The host chooses `{ "type": "mode", "modeId": "deathmatch" }` or passes `null` to restore map defaults. The first command needs a known alternative somewhere in the catalog. A room can retain that `modePreference` on a map without it. Resolve only the preference with `preferredMode`. Check the actual `modeId` against the original map on both ends. Keep the field absent for a default.

The first of up to 32 entries in `room.queue` is the current selection. Each entry has a distinct server-issued `id`, a `gameId`, a `mapId`, an optional resolved `modeId`, the member's `addedById` and their name at the time, `addedBy`. A repeated map can have a different ID. The [queue tests](../tests/rooms/queue.test.ts) exercise this with two games that share a mode and use different teams.

- Any member can send `queue-add` with a game, map and `position` of `front` or `end`. During a countdown, loading or play, front means just after the current round. That round stays in place. Otherwise front becomes the selection. The host service remembers the previous entry’s game and map settings in case it comes back to the front. When the mode changes, use the new mode’s map settings.
- Send `queue-remove` with the entry ID to remove your own choice. The host can remove any unlocked entry, replace the selection with `select`, or send `queue-move` with `id` and `beforeId`. A null destination moves it to the end. Removing the last choice leaves the party together.
- A successful finish displays the previous result and selects the next round. The last choice remains for a rematch. An interruption, failed load or invalid result keeps the same choice. The host launches from the lobby by default.
- The host can enable `auto-next` with `enabled: true`. After a successful finish with a playable successor, the room publishes `advanceAt` in Unix milliseconds. The host service rechecks the launch after ten seconds. Disabling the option, a new selection, a rule or seat change, or losing the host or a seated connection cancels the countdown. A replacement connection for the host or a seated player also cancels it. The lobby sends the observed `roundId` with `return` so that ending a round just as it finishes cancels its countdown and keeps its result. A new host starts with `autoNext` off. A manual launch still uses the normal loading and readiness checks.

### Run a public rotation

The [public host interface](../server/room/public.ts) runs on the player's machine. It accepts authenticated pipes from a trusted operator. It does not expose a new listener. The [loopback tests](../tests/rooms/public.test.ts) exercise it with the Example game, including a group of three, a late observer, reconnects and repeated maps.

1. The desktop owner prepares a separate room, chooses a rotation and requests `publicOffer(code, playerId, localKey)`. The owner must be alone in the lobby with no earlier result, notice, guest credits or active invitation publication. Only the local creator can open it. Until activation the offer reserves nothing.
2. The operator reads `current()` and opens the offer with the listing ID and moderation callbacks. The route checks ownership and room conditions again. A public room rejects ordinary invitations and internet sharing. Set the rotation before opening it. The smallest maximum sets the number of places and must meet every map's minimum.
3. Give each visitor a fresh authenticated pipe. Check `accepts(group)` before spending the group's approvals. Call `admit(group)` without yielding. The host checks capacity again, binds every visitor and sends one complete roster. Do not send an extra `join`. On recovery the operator binds the new pipe through that visit's `resume`, then the visitor sends its rotating room token. Leaving the visit preserves a separate connection to the friends party.

Use the optional `room.publicServer` object to show attendees separately from friends. Its `id` identifies the listing. Count `seats` and `publicServer.waiting` against `publicServer.places`. Waiting members enter play on the next launch. They never enter a running match. Everyone else is in `sittingOut`. An owner who waits for a place in private gets one when the server opens. Nobody can sit out of a place on a server. Opting to watch releases it, and so does leaving. `current()` reports `space`, the number of people who can still come in to play or to watch. It counts everyone in the room and every session on the host, and it is zero while the owner is away. Hide the seat and move controls for members in `publicServer.watchOnly`. They must join again to play, even after turning off the view or reconnecting. Leaving the room removes them from the list. The 64-member room limit includes the owner, observers and reconnecting players.

Choose a public name before joining or publishing. The server keeps it for the visit. The host launches first. A successful finish moves that entry to the back, even for one map. Each entry keeps its settings. Changing games ends the spectator view. Observers stay in the room and may opt in again if the new game allows it.

In the lobby, `publicServer.rotating` tells the app whether the server will launch automatically. When true without `advanceAt`, the server is waiting for players. Once it has enough players, a required empty team takes one player from the largest side. This changes only the next roster. The ten-second countdown starts when all seats and the owner are connected. Losing quorum pauses rotation. Regaining it starts a full countdown.

A departure during loading or a drop below the map minimum during play restarts the same entry once enough people are present. `publicServer.interrupted` carries the interrupted match ID until the next launch or a host stop. The host can stop automatic play with `return` even while waiting for players, then start again manually. Timeouts and game failures also wait for a manual launch.

The owner can remove an attendee even during play. The operator must first confirm the block against its own record of that attendee. Closing the server or losing its owner beyond the reconnect window ends all visits. A visitor never inherits control. Account checks, access policy, file distribution and routing to other machines are separate from this room interface.

### Visit a public server with friends

A private party keeps its invitation, queue, seats and team choices throughout the visit.
The [operator](../relay/hosting/README.md) must be available to this lobby. The Example game
exercises the following messages over separate connections in the [group tests](../tests/hosting/groups.test.ts).

1. The leader sends `propose` with the selected `server` listing. This stops the countdown.
   The lobby receives `room.proposal` with an ID, the listing, an expiry time and an answer per respondent.
2. Each member, including the leader, sends `answer` with the proposal `id` and a `choice` of
   `play`, `watch` or `pass`. Watching requires support from the game. A player can change their answer.
   The connection numbers each play or watch request. Only the member who sent it gets the matching
   `visit` notice. The app receives a one-use invitation through `onVisit`. Start the separate operator
   connection immediately and keep the private one open.
3. Members see each other's choices and whether access is `needed`, `approved` or `refused`.
   Keep passwords, account sessions and tickets out of room commands and shared state.
   The leader sends `confirm` with the proposal ID once everyone has answered and every visitor has approval.
   Nobody moves if the group does not fit. Change a choice or wait for space and try again.
4. On success, `room.visiting` lists the proposal ID, the original listing and private IDs of members away.
   The public server assigns its own IDs. Return with `back` and the visit ID. The leader can add
   `all: true` to recall the group. Private launch waits until everyone returns.

While the proposal is open, a private launch leaves everyone's answers and approvals intact and
returns an error. To start a private game the leader must first send `cancel-proposal` with the
proposal ID. The auto-next setting stays on if selected, but the stopped countdown never resumes.
Changing a name, changing membership, reconnecting or losing the server also ends a pending proposal. It expires
after 90 seconds. After confirmation, a private reconnect keeps the visit. A new leader inherits
recall for the remaining members. Leaving the private party does not end a public game.

### Open a visitor connection

The [local operator](../relay/hosting/README.md#connect-a-local-lobby) serves one trusted release.
Read listings at the lobby's own `GET /servers?gameId=…`, optionally with `&modeId=…`.
When the trusted host explicitly connects the operator to a loopback lobby, the uncached
`/catalog.json` response supplies its origin in `GameLobby-Operator`. The browser checks that the
catalog came directly from that lobby. A server row contains no address. The approval tab alone
uses the operator's origin. Keep the private party connection open for invitations and recall.

1. Open a separate same-origin WebSocket at `/visit?revision=…`. Send a [visit request](../shared/visit.ts)
   within eight seconds, in one text frame of at most 4,096 bytes. Include `type: "visit"`, the
   configured `operator`, the selected `server` row, `name` and `choice` of `play` or `watch`.
   Only a party visitor adds `party` with the proposal `id` and the member's one-use `ticket`.
2. Save the `key` in the `route` reply in memory. A protected server also requires a `challenge`.
   Open the operator's `/access#<challenge>` in a separate tab with `noopener,noreferrer`.
   Never forward a link, put credentials in the socket URL or copy them into the party.
   The operator sends a `pulse` every 3.5 seconds while awaiting approval or confirmation.
   A pending visit expires after 90 seconds or when its proposal ends, whichever comes first.
   If a protected solo visit finds the server full or the host reconnecting after approval,
   the same tab can retry for up to 30 seconds from the check, within those 90 seconds.
   This keeps the approval for that visit without reserving a place.
3. A party visitor receives `waiting` once after approval. The leader then confirms the group.
   A solo visitor proceeds directly. The public room sends `session` followed by a full `state`.
   Save the first token in memory. The host assigns the public identity, name and
   initial role. A watcher remains in `watchOnly` even after turning off the view.
4. To reconnect, send `recover` with the saved `key` on a new visitor socket. Wait for `paired`,
   then send `resume` with the latest public room token. Save its replacement, send `session-ack`
   and check the new state against the same public identity and server. The key alone cannot
   recover a seat. Discard both credentials when leaving.

The [Example game tests](../tests/hosting/operator.test.ts) cover cancellation, recovery and denial.
Close code 4002 ends the visit deliberately. If the visitor cancels before receiving the first
`session`, close the visit socket with 4002. This releases a place the host has already assigned
without sending a room command before admission. After a connection loss, recovery still
requires both the route key and a room token.
Codes 4010 through 4016 mean, in order, unavailable
server, changed selection, full room, refused access, cancelled or expired request, busy operator
and reconnecting owner. Retry a busy operator within the recovery window. A group can retry confirmation
with its existing approvals while the room is full or the owner is reconnecting.

### Show who is ready

Every connected member can report on the current choice, even while sitting out. The host can still launch at any time the map allows. Neither signal counts as a loaded game.

- A seated guest can send `{ "type": "ready-up", "ready": true }` to appear in `room.readyUp`. Send `false` to take it back. Sitting out or becoming host clears that guest’s Ready signal and keeps their download status. The connection adds the first queue entry’s ID and any mode preference as `expected`. A new first entry or a change of mode preference clears the list.
- Send `{ "type": "download", "gameId": "arena", "mapId": "sluice", "status": { "percent": 47 } }` to update your own entry in `room.downloads`. Use a whole number from 0 to 100. Report `"ready"` after verification, or `"missing"` if the device needs files. An absent report means the device has yet to check. Report again after changing the game or map. Repeating the same map keeps its file status.
- The connection keeps the latest download update and sends at most four per second while the map stays selected. The service groups percentage changes into one update per second. Other room changes and completions can show them sooner. Report only on change or when asked by a new lobby state with no entry for this device. Never send the rest of the library.

Leaving or losing the connection removes that member’s reports. Launch clears all reports. The [room tests](../tests/rooms/status.test.ts) exercise a waiting friend, replacement connections and changes of map. During loading, use the match-specific `ready` command and [progress reports](../shared/protocol.ts).

### Loading a match

Each seated player has two minutes to make progress. One player's activity cannot keep another seat alive. The host can end the attempt at any time. Spectators load independently.

During download the browser sends `progress` with the match ID, a whole `percent` from 0 to 99 and an optional `received` count. It reports at most once every two seconds, even if the percent stays the same. Count decoded bytes once per distinct file across the core and selected map, including cached bytes. A retry or reconnect can repeat an offset. Only a new high within the selection's advertised size refreshes the wait. The service shares just the stage and percentage with the party.

For long downloads the service requires 600 KiB of new data per ten minutes for each player. Extra bytes cannot buy time in a later window. A shortfall leaves the existing idle timer running so verification or a delayed report can still arrive. The player must cover that shortfall before further data refreshes the timer. A browser that only reports percentages has ten minutes to download. These reports help the host decide how long to wait. A client can still claim plausible progress without reading the data.

After verification the browser sends `progress` at 100 without a byte count. That starts a separate ten-minute startup limit. A first `preparing` command also starts it if the completion report was lost. New preparation milestones refresh only the two-minute idle timer. Only `ready` releases the seat's wait. The [Signal example](../tests/packages/preparation.mjs) exercises early preparation and a rematch. The [room tests](../tests/rooms/acquisition.test.ts) cover progress below one percent of a large selection.

### Watch without taking a seat

The [game opts in](integration.md#offer-a-spectator-view) by providing a separate public view. Use `spectator: true` on `join` to watch from an invitation, including after launch. A normal join still waits for the lobby. An unsupported game refuses a request to watch instead of putting the guest in play.

In the party, send `{ "type": "spectate", "spectating": true }` to watch. The connection supplies the queue entry ID in the lobby and the match ID during loading or play. Watching gives up a seat. A seated player must finish the round before switching. A waiting member can opt in at any time. Send `false` to stop watching, or take an open seat in the lobby to play again. The host can remove a viewer but cannot put them into play. Watching continues between maps of the same game. A game change leaves the member sitting out.

`room.spectators` lists member IDs. A spectator can never be in `room.seats`. Once the frame starts, the client sends `watching` with `active: true` and the match ID. This subscribes only that connection to the public stream. Failure or disconnection stops delivery. The client restores the subscription on reconnect to the same match. The worker knows only if anyone is watching. It has two separate slots for pending spectator snapshots. The [room tests](../tests/rooms/spectators.test.ts) exercise loading, packet isolation, seat changes and removal.

An organizer who chooses to watch keeps control of the party. If the organizer leaves during play, control passes to a connected player in the match. If all remaining players are reconnecting, the first remaining seat holds that role until it returns or expires. Viewers count toward the party and internet guest limits.

### Keep choices between rounds

The host sets `{ "type": "teams", "policy": "keep" }`, `"shuffle"` or `"default"` in the lobby. The room omits a default policy. The service remembers sides by seat and team index, even through an individual round, a handover or a reconnect. A shuffle deals the human roster as evenly as possible at launch. The roster in the frozen match is authoritative. Both preferences stay in the room.

The lobby includes an `expected` key on selection changes, settings, team changes, seat requests and launches. A `select` can replace only the first entry that the host saw. [selectionKey](../shared/protocol.ts) ties the host’s game and map settings to that entry. Map settings also depend on the active mode. Player settings follow the game across rounds. Team choices depend on the game, map and mode. Seat requests also check the team policy. Two people can take open seats at the same time. Launch checks the policy, seat order, first queue entry ID and `note`. The host service sets a note when a change in the party stops a countdown, so a launch from before that is refused even if the seats stay the same. An edit by the host stops the countdown without a note and leaves the key alone. An edit that arrives after its selection changed is refused. Older messages can omit the key.

A friend waiting for a round to finish retries every two seconds on the local network. Over the relay, allow four seconds for the first retry and eight seconds after that, plus up to half a second of jitter. This leaves time to join during the ten-second break when the connection is responsive.

If the next retry would fall at the deadline, the page can try once more when the browser reports it is [back online](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event). The original timer stays in place. The signal cannot interrupt an attempt or prove the host is reachable. The page resumes play only after the host confirms the original seat. If the connection check gives up after the extra attempt, the page sends `leave` on any still-open paired connection. That can close an otherwise empty party. If the message cannot get through, the host applies its normal timeout.

Most party updates are complete `state` messages. When a full table would exceed the 256 KiB frame budget, the [encoder](../server/room/state.ts) sends `columns` instead. It uses field order from the catalog, with zero-based indices for choices. A result always uses the frozen game, map and mode, even after the host switches games. Each statistics row follows the shared columns and those of the active rules in that result. A missing statistic is `null` and zero is a value.

In a large room the host applies edits immediately and can combine several roster or preference changes into one broadcast. A player joining or returning gets a complete copy straight away. Launch, play and final results go out immediately.

During loading and play each full broadcast sets a new `base` for the whole party. While a new roster is pending, the host holds back indexed updates. A private welcome can arrive without a base. Returning to the party clears it. The following updates replace whole columns for that base. Never add their values to the previous columns.

- `loading` sends progress and ping by current party order, plus a list of ready player indices in readiness order.
- `live` sends ping by current party order, scores by frozen player order followed by computer players, and team scores in the selected mode’s team order. A missing value is `null`. Zero is a score.

The [sender](../server/room/party.ts) and [reader](../web/network/validate.ts) must agree on those orders. Test a teammate leaving, a guest reconnecting just as the last seat becomes ready, and a switch to a map with different teams and statistics. See [playtesting](playtesting.md) for real party tests.
