# Admission for one published server

The trusted operator owns one [admission handle](service.ts) per live listing.
The handle runs in memory in one Node process. It opens no listener.

## Visitor sessions

Call [`createVisits(resolve)`](visits.ts) once per trusted operator and share the service across listings.
Pass the account service's synchronous resolver. Keep visitors, consent objects and session
checks inside that operator. Never send them to a device.

1. For each authenticated connection, call `visits.visitor(source, signal, account?)` once.
   Supply a stable, opaque source key from the operator (1 to 128 characters). Abort the
   connection signal on disconnect. Omit the account token for a new random guest identity.
   An invalid token or exhausted budget returns `undefined`.
2. On each visitor's consent, call `await visitor.approve(gate, password?)`. Keep the returned
   opaque object with that visitor. A refusal returns `undefined`. Call `discardVisit(consent)`
   for each stale result, including one that arrives after its connection closes.
3. Check roster and capacity, then call `redeemVisits(gate, consents)` with the original objects.
   Failure returns `undefined` without consuming the group. Success returns ordered
   `{ alias, current }` entries. Install the group without yielding. Only the alias may go to the host.
4. Use `visitor.current()` or the returned `current()` to recheck the same connection and account
   session. The room handles duplicate attendance and disconnection. Call `visits.close()`
   to invalidate every visitor. Close the listing handles separately.

`discardVisit(consent)` removes that exact handle and releases its outstanding token.
It returns true when it removes a handle. Repeated calls and copies return false.
Other approvals on the same account or device stay valid. Discarding an approval
frees its slot without refunding a request or a password check.

Only the operator can opt into a longer hold for a [party proposal](../proposal/README.md).
Call `visitor.approve(gate, password, 'party')` inside that proposal's approval request.
The visitor uses `gate.partyPrincipal(principal)` internally to start the clocks before
queueing. It passes that principal to `gate.approve(principal, password, 'party')`.
The 90-second limit starts at each request, including queue time for the visitor
and password work for the gate. Either elapsed time or wall time expires the hold.
Only the current answer on the live proposal may use this single-use consent.
Session checks still apply at redemption. The hold does not limit an admitted visit.
Omit the flag for ordinary joins. Other values fail, including numeric durations.

| Limit | Per source | Across the operator |
| --- | ---: | ---: |
| Live visitors | 128 | 1,024 |
| New sessions | 128 burst, 8/s | 1,024 burst, 32/s |
| Pending requests | 64 | 128 |
| Approval requests | 128 burst, 4/s | 512 burst, 16/s |

Each visitor can have one request in progress. Eight password checks can run at once.
The rest wait in arrival order for up to 15 seconds. The service never retries. It drops
requests for replaced or closed gates before starting work. Running checks finish, but stale
results are discarded. Transports must independently authenticate connections and protect secrets.

## Listing handle

- After reserving a listing, pass its lease to `createAdmission({ listingId: lease.id, signal: lease.signal })`.
  An optional `clock` returns monotonic milliseconds. Keep the handle across lease renewals and map changes.
- `await gate.setAccess({ accountsOnly, password? })` enables joins on success.
  Omit the password for open access. A password contains 1 to 128 UTF-16 code units of well-formed text.
  Every call immediately revokes outstanding approvals and pending checks. Only the latest call
  can enable joins. Publish matching access flags only after success. A failed update returns `false`.
- `await gate.approve(principal, password?)` returns a private, single-use token valid for 30 seconds by default.
  Keep each token with the consenting visitor at the operator. Omit the password on open listings.
- `gate.discard(token)` returns true if it removed that token from this gate's pending entries.
  Use this only for tokens that the operator holds directly.
- `gate.redeem([token, ...], accept?)` checks 1 to 64 distinct principals together. An optional
  synchronous check receives the proposed aliases and must return true to admit them. Use it
  to check the room and prevent duplicate attendance before spending approval. Success consumes the
  tokens and returns server-local aliases in input order. Approval and redemption both return
  `undefined` on refusal. A failed group consumes no tokens.
- Before calling `gate.ban(alias)`, authenticate the host and look up the current member in the room.
  A server-specific prefix catches foreign aliases but cannot prove membership. A `true` result
  blocks pending approvals and future sessions until shutdown. Disconnect the member separately.
  At 2,048 bans the handle keeps existing bans and returns `false` for new ones.
- `gate.close()` permanently clears the handle. The lease signal closes it on withdrawal, expiry,
  revocation or directory shutdown. A new handle has different aliases and no prior bans.

## Trust and limits

The visitor service builds each principal from the operator's own session. The gate checks
the exact session at approval and redemption. Never trust claims from party messages or
device IDs. Keep addresses, credentials, approvals and principals out of host and game messages.
A new guest identity can bypass a guest ban. Use accounts-only access for account moderation.

Each listing allows 256 pending approvals, four per identity. Each identity gets five password
checks and recovers one every 12 seconds. The listing allows a burst of 64 checks and four
password updates. Each budget recovers one per second. Malformed passwords and busy refusals
at the job limit spend no attempts. Expired approvals and idle rate limits are pruned on use.
The module accepts at most 16 concurrent [scrypt](https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)
jobs across listings. It uses [OWASP's 16 MiB parameters](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt).
Refusals can differ in timing. Any future network adapter needs its own transport protection,
request limits, and control over who can publish.

Run `node --import tsx --test "tests/admission/*.test.ts"` from the repository root.
