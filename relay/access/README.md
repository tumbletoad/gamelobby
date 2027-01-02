# Approve one local visit

This page tests protected visits to a player-hosted server. Use synthetic mailboxes, codes, and passwords only.
The [operator](service.ts) owns the page and the checks. The player hosting the game receives no credentials.

1. Bind a dedicated HTTP server to `127.0.0.1` on an ephemeral port. Limit connections, header size, and request time.
   Disable HTTP logging. Route upgrades separately. Serve no lobby, game, or account endpoints on this origin.
2. Call `createAccessPages({ origin, accounts })` with the exact `http://127.0.0.1:PORT` origin.
   Route all HTTP requests to `pages.handle`. For account checks, inject [createAccounts](../accounts/service.ts)
   with in-memory test delivery. The [terminal trial](../hosting/README.md#try-an-account-only-rotation)
   supplies its own adapter and names the terminal in the prompt. A rejected address stays in the
   field for correction. Omit the adapter for password-only tests.
3. Check the listing with [hosting.inspect](../hosting/README.md). For each protected visit, call
   `pages.issue({ server, choice, signal, approve })`. Bind the callback to the authenticated visitor,
   listing, and play or watch choice. Keep one live page per visitor. Abort the previous request before issuing a new link.
   Abort on withdrawal, disconnection, or a change to the visitor, listing, or role.
   Open servers need no page. Missing requirements or a full queue of approval pages return `undefined`.
   A page does not reserve a place. [Hosting](../hosting/README.md) checks room for visitors and players at admission.
4. Open `origin + '/access#' + challenge` in a new tab with `noopener,noreferrer`. Treat the link as a secret.
   Only use links you requested on the same machine. Approving a link sent by someone else lets that person in.
   The first tab to claim it wins. Reloading or closing the tab requires a new link.
5. In `approve(accountToken, password, { signal, current })`, use the operator's [visitor API](../hosting/README.md).
   Unneeded credentials are `undefined`. Follow the cancellation rules below.
6. Call `pages.close()` on shutdown. Close the listener and account service separately.

## Commit and cancellation

After asynchronous work, recheck the session, role, listing, and proposal deadline. Call `current()` immediately before
committing, with no intervening await or callback. It checks both clocks, the active attempt, and the HTTP connection.
It returns false once this attempt finishes, even during a retry. Return `true` only after accepting the visit.

The lobby must show why a visit ended, even if the approval tab is idle or closed. Recheck the selected server
after a failed check. Cancel the link when the server is gone or has changed, then offer a fresh listing.
During a submission, aborting with `changed`, `gone`, `full` or `reconnecting` also tells the tab what happened.
Other cancellation details stay private. Return `false` for denied access only. On password servers this
asks for another attempt. The last allowed attempt carries a warning.

If a solo visitor has a valid permit but the last place was taken or the host disconnected, keep that
permit in memory and return `full` or `reconnecting`. The visitor can choose **Try again** in the same tab.
The next submission has an empty value. Use the same permit, visitor socket, server and role. Recheck
admission without another password. This reserves no place. The earlier of the original link deadline and
30 seconds from starting the successful check ends the wait. Further retries cannot extend it.
For a party, the leader retries confirmation in the lobby with the existing group approvals.

The callback's signal spans password retries. It aborts on terminal failure, expiry, cancellation, shutdown, or a
disconnect detected during approval. Revoke abandoned grants on abort. Discard any grant from a failed attempt
before returning `false`. A disconnect can only be detected once the server observes it.
Keep the original request signal live through the return. Successful approval leaves the callback signal intact.
The operator must revoke the successful session when the visit ends. The page revokes abandoned sessions.

## Limits

With JavaScript enabled, the [page](page.ts) removes the fragment immediately. It claims the challenge once with a random key held in
tab memory. Each subsequent same-origin JSON POST to `/access` must match that key, step, and turn.
Responses contain only presentation data or an outcome. The page ignores ambient loopback cookies and rejects Authorization headers.
Verify the origin before entering details. This assumes a trusted machine and browser.
If JavaScript is disabled, close the tab without sharing the address. It still includes the private link.
An invalid email address returns to the field only for correction on the same page. The operator never echoes
the address, password or code. The countdown is visual. The field description gives the time limit.

The first of 90 seconds of elapsed or wall time ends access. Verification and retries share this deadline.
One visit allows three email address attempts, one code request, five code attempts, and three password attempts.
Passwords may contain 1 to 128 UTF-16 code units of well-formed text.
The [account service](../accounts/README.md#limits) allows one delivery per address per 60 seconds and three per
15 minutes across visits and Settings. All addresses share a limit of 60 deliveries per 15 minutes and eight simultaneous deliveries.
Every code prompt looks the same, including when delivery fails or is suppressed. If no code arrives, wait 60 seconds,
then open a new link from the lobby. After three requests, wait 15 minutes. A previous link's code cannot unlock a new visit.

At most 64 visits and 16 concurrent submissions can be active. A stalled callback occupies its slot until it settles.
Issuance allows eight per second with a burst of 64. Page views and valid same-origin POST requests each have
their own allowance of 32 per second with a burst of 256.
Bodies must fit in 1,024 bytes and arrive within five seconds.

Run `node --import tsx --test tests/access/service.test.ts` and `npm run check` from the repository root.
For the Chromium check on Windows, [install the matching headless shell](../../README.md#develop-and-test).
Other systems use Chrome by default. Firefox and WebKit need the builds matching the project's locked Playwright version.
The loopback checks exercise HTTP and account verification. To exercise a browser, run
`node --import tsx tests/access/browser.ts chrome`, then repeat with `firefox` and `webkit`.
On Chrome and Firefox, `--screenshots` saves private views of the synthetic flow under `.audit/access/`.
WebKit skips capture because Playwright injects an inline style that the page blocks.
All three engines check for content security policy violations with or without the flag.
