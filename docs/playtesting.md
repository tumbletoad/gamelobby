# Testing a party

The first question is whether two friends can get into a game, finish it and play something else together. Test that journey on the build you intend to share. See the [commands](../README.md#develop-and-test) and [operating limits](../SECURITY.md).

## Start with a clean copy

Record both Git revisions, the catalog revision in `dist/catalog.json`, OS, browser or desktop version, graphics adapter, display refresh rate and connection type. Use a disposable browser profile. Leave personal game files and preferences alone. Remove names and invitation links from any recordings you share.

Run `npm run setup` with the lobby and Arena checkouts side by side. Use `npm run setup:desktop` for the packaged app. Check the browser host and the packaged app separately. A packaged copy contains a fixed release. Rebuilding the browser host alone can leave it on a different revision.

### Check a change across repositories

The `party` job in each repository checks out the other project at a fixed commit. Both projects keep this job in [`.github/workflows/test.yml`](../.github/workflows/test.yml). To repeat a job, check out its companion at the listed `ref`, run `npm run setup` in GameLobby and then run `npm run test:soak -- --players=4 --delay=0,25,55,90 --seconds=10`. The Arena job also runs `node tools/shaders.mjs --map all --check` in Arena.

For a change to both projects, test the pair together first. Make both reviewed commits available and update the companion references to the versions you tested. A green short run checks startup, connection recovery and a change of party host. Play complete rounds on the actual devices before sharing a new build.

### Check a packaged Windows host

GameLobby also runs the `party` job on Windows x64 with Node 22. It builds the app with its optional timer and checks the package without launching it. To repeat that step after `npm run setup`, use the Visual Studio C++ x64 tools and a Windows SDK. Run these commands in `desktop`.

```powershell
npm ci --ignore-scripts --include=dev --include=optional
npm run package -- --with-timer
npm run test:archive -- --with-timer
```

The check compares the embedded files with the host build, matches the archive header to the executable and checks the timer against the size and digest in the app. For the standard desktop package, omit `-- --with-timer` from both commands.

To test a running Windows host, return to the GameLobby checkout and run the following command.

```powershell
node --import tsx tests/network/desktop-timer.mjs --exe "desktop/out/GameLobby-win32-x64/GameLobby.exe" --dist dist --expect-timer
```

Omit `--expect-timer` for the standard package. Repeat with `--internet` to check a profile configured for a local test operator. It publishes nothing. Check recovery and the change of party host in both runs.

## Try a game night

| Try this | What to look for |
| --- | --- |
| Start a party in the desktop app. Invite a fresh browser on a second device. | The guest can pick a name and join without signing in. The host can tell that the guest arrived. No game package downloads just for looking at the party. |
| Pick Sluice on **Map default**. Choose opposing teams. Change a rule and rebind a guest control. | Both players see the new rule. The binding stays private. The party layout and keyboard order remain familiar. Together the game and map pictures take at most half the window, including at high zoom. |
| Select **Download now** in the guest browser. Launch halfway through. | Only the core and Sluice transfer. Launch reuses files already arriving. The party never waits for a second copy. |
| Click into the game, move and use a pump. | Each player can tell what is loading. The round waits for the party. The first movement works without clicking twice. Both players hear and see the same pump change. |
| Press Escape. Open Preferences, change a control, then play again. | The cursor is usable in the lobby. The game ignores typing while a field has focus. The new control works after resuming. |
| Interrupt one connection briefly during play. | The guest recovers the same seat. No second avatar appears. The host can keep playing. |
| Finish the match and choose Rematch. | Players agree on winner, scores and team totals. The lobby keeps the same party. With storage available, the browser fetches no package files on rematch. |
| Change to Heliostat. Play to the end. | The lobby replaces team choices and pump rules with individual scoring. Only the new map downloads. Watch a contested beam and check that scores change as the rules describe. |
| In a fresh browser profile, play a round. Turn off recording in History, reload, play again and clear the game files. | Only the first result appears. Clearing downloads leaves settings and past results intact. |
| In a fresh desktop profile, play once, turn on recording in History, then play again. Restart the app on another port. | Only the second result appears. The name, key bindings and recording choice survive the restart. |
| Turn off recording and clear history in the desktop app. Restart on the original port. | No old rounds return. Current settings stay in place and recording stays off. |

In another run, change maps during the download. The old map should stop, leaving verified files intact. The game core should finish without repeating a request. Leaving the party or choosing Cancel should stop that transfer. The browser should show how much of the new choice is missing and wait for **Download now** or **Launch**. Try the core-only download in Settings too. It should leave only the selected map to fetch.

Repeat with different players hosting. Try solo practice, an odd number of players and a full room. Try keyboard-only lobby navigation, dark appearance, a narrow window and 200% zoom. Ask a first-time player to describe the objective, the team of the nearest player and why the last death happened before explaining any of them.

### Change the rules and keep the party

1. Play Sluice on **Map default**, then choose free-for-all deathmatch without leaving. Keep a guest on **You**. Check the rules on each seat. With files still cached, the change should fetch no new game files. Check that kills count and pumps have no effect.
2. With four friends select team deathmatch. Set **Keep the same**, choose sides and change maps. Switch to individual play and back. Verify the same teammates, including after a reconnect. In a second game with different team IDs, compare people on each side.
3. Choose **Shuffle each match**. Launch twice, including a rematch. Check both loading screens and the in-game teams against the same roster. Sides should differ by at most one human. With four people on two sides, look for new teammates.
4. Choose a map without the preferred mode. Everyone should see the fallback. Change back and verify the preference returns. Restore **Map default** and **Reset on each map**. Confirm that the last result and saved history still name the rules actually played.

### Check a graphics failure safely

On a working test machine, run `npm run test:app -- --only=graphics`. The [test game](../tests/packages/fixture.ts) reports a simulated graphics failure through the SDK. It never needs a real driver timeout.

- During loading, everyone returns to the party. Only the affected player sees the graphics warning.
- During play, the others keep playing. The affected player can stay for the result or leave.
- On the next launch, the affected guest must agree before the game opens. Check that nobody else receives device details.

If a display actually freezes or a driver resets, stop testing on that machine. Record the time and time zone, build, map, client, rendering API and which other graphics jobs were active. Keep system logs private. Check for other reports with the same timestamp or dump name before counting incidents.

### Optional private relay

`npm run test:internet -- --fixture` uses a small game for a quick check. `npm run test:internet` uses the desktop source, packaged HTTPS operator, Chrome and the built Arena. These tests run without an external operator, put the test clipboard in a disposable folder and trust a temporary certificate only in the participating clients. See the [relay guide](../relay/README.md) before trying remote hosting.

Use a fresh build for the rehearsal. The operator package checks the compiled host, worker, relay and staged game modules against the release. A change to one of them requires a rebuild. The test desktop pins the temporary certificate in its own copy of the utility. Test the final packaged app separately.

In the small game, start a round before the guest presses **Join party**. Leave the waiting screen open. End the round and check that the guest joins the same party without another click. The link should disappear from the list of unused invitations. The automated test checks that two separate attempts during play leave one player and one unused link. Once the guest joins, it opens the link in a fresh browser session and checks that GameLobby refuses it as used.

Leave LAN sharing off. Compare the host and guest results, renew sharing during a party, and stop it during a rematch. The rehearsal adds a second browser over the host’s loopback address. Only the internet guest should disconnect. The direct guest should still be able to move and receive updates in the same match, then return to the party with the host. This exercises the direct connection without opening a network listener to other devices.

Check the separate case of a guest opening an invitation and waiting until after Stop to press Join. An outdated tab should refresh before spending a valid invitation. Restarting the operator ends the sharing session. A page refresh after joining loses that seat's credentials.

For an occasional test of both deadlines, run `npm run test:internet -- --full-lease` with Arena. Allow three hours and five minutes on an awake machine. The host renews from the party after 61 minutes. An unused link should still expire after ten minutes, while the seated guest can finish another map beyond the original two hours. During the final rematch, sharing expires. Only the guest leaves. The host returns to the party and invites a replacement. This test gives its temporary certificate four hours to cover that last connection. It uses the normal clocks and sharing limits.

## Measure the slowest player

Measure from opening the lobby or invitation through the first controllable frame. Record time spent waiting for human decisions separately. Include the countdown. Our target is under 30 seconds. Keep failures in the report. Record a cold launch, a rematch, a different map and launches after saving just the core or the whole selection in advance. List actual transferred bytes as well as decoded package sizes.

The browser test starts its clock as the host opens the first page. It includes creating the party and joining the other players. For the first map it records three times at the guest. The script sees **Go**, waits for a live host update and presses forward. It records the outgoing command and then the first later update that acknowledges that command and places the guest at least two centimetres away horizontally. With `--delay`, that update must cross the return delay too. These measurements include the test driver’s response time. They cannot tell you when the player first sees the movement on their display.

Try a guest on a slower connection in Chrome or Edge.

```sh
npm run test:browser -- --mbps=25 --delay
```

Only the first guest, River, shares a 25 Mbps limit across HTTP downloads. The test checks that the browser applied the limit to every game file. Here `--delay` also sets a minimum HTTP latency of 90 ms and delays game messages by 45 ms each way. The host and any other guests stay on the local connection.

To try three friends following one invitation at once, add `--together`.

```sh
npm run test:browser -- --together --mbps=25 --delay
```

This starts three separate guest contexts in parallel. Each gets the specified download limit and delay. The host stays on the local connection. The test records the last join, watches for **Go** in all four views and times the first movement on River’s seat. Then it checks control of the other three players in turn because they share one mouse. Only River’s timing includes a complete path from invitation to movement without waiting for the earlier control checks. It samples the HUD once per animation frame. A stalled or hidden window can delay that observation. All four share a computer and a browser process. They can compete for CPU and GPU time.

To give all guests one shared upload budget, add `--upload`. Run the same check twice and give the guests a ten-second head start on the second run.

```sh
npm run test:browser -- --together --upload=50 --mbps=100 --delay
npm run test:browser -- --together --upload=50 --mbps=100 --delay --ahead=10
```

The test limits outgoing traffic to guests over a separate loopback port, including live game messages. The host plays on its usual link. The limit covers TCP payloads, excluding packet headers. It does not simulate congestion or packet loss. It applies to the computer serving the files. A separate internet operator can serve them instead of the host.

With `--ahead`, the guests choose **Download now** before launch. The test still counts each missing file exactly once. Compare the time from the invitation with the time from **Launch**. The first includes the time spent downloading in the party. The second shows how much waiting remains. Before launch, the test counts only completed file bodies and records outstanding requests separately. The combined body total covers both phases. Loading to verification and verification to ready measure only the launch phase. A game can start preparing before verification finishes.

Compare the time from the invitation to confirmed movement with the time from the host’s first page. The invitation clock starts when the script opens the guest browser context. Neither clock includes time a person might spend reading or choosing options. Each launch reports file body bytes as transferred, after any compression and excluding headers. Expect zero on an immediate rematch with the files still cached. Keep the four-second countdown in the total.

For motion, record frame times, input response, snapshot gaps and correction distance, including the worst instances. Try a short burst of lost connectivity as well as a steady delay. A steady 45 ms each way adds approximately 90 ms to a round trip. It cannot reproduce a congested wireless link. Check what both players actually saw when a shot landed at the edge of cover.

Use the [soak test](../tests/play/soak.mjs) to repeat real matches with scripted clients. It exercises the host, simulation and connections without rendering. Run browser checks separately for the graphics, audio and input paths. Label every observation as scripted, measured in an instrumented build, or reported by a player. Keep local, tunneled and public network results separate.

Try `npm run test:soak -- --delay=0,25,55,90` for one player on the host machine and three slower links. Each number adds that many milliseconds in each direction. The list follows the players. When the leader leaves, the new guest takes that delay. In each report the first link belongs to the current leader.

The test interrupts one player during loading and another in live play. It waits for every player to send a command during live play and see the host acknowledge it in a later snapshot. It repeats that check after every interruption in live play. A short run can take longer than `--seconds` to finish these checks.

Each link's `confirmedAtTick` gives the host tick before the first live interruption and one after each recovery. Longer runs interrupt another connection every 22 seconds. The first recovery must prove that everyone can still play. If the match ends during a later recovery, a final `null` marks any player who ran out of time to confirm a new input. Everyone must then see the same result. Use `--complete` to wait for results instead of asking the host to end a short run.

In `links`, compare each connection's round-trip time with its 95th and 99th percentile visual offsets. The offset is how many millimetres of a local position adjustment the game still needs to smooth out. A shove can affect it. Count frames when the player is alive in open play, excluding their disconnection and the first second back. A missing sample reads as `null`. The separate `maxCorrection` field includes every correction in the match and reports the largest in metres, before smoothing.

## Review and retest

Have someone outside the change repeat the failing action on the same release. For game changes include someone who has not read the intended solution. For package or protocol changes include a second game and verify that the documented SDK works from a separate checkout.

Record the first wrong step, expected result, observed result, affected seats, reproduction count and a small piece of evidence. A failed launch, mismatched result, lost control, crash, unintended sharing or wrong package blocks sharing the build. After a fix, repeat the original failure and then the whole party journey. Mark workarounds and untested platforms explicitly. A passing script cannot decide whether a match feels good.
